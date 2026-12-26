/* Workshop Google Drive appDataFolder sync helper
   - Gist 기능은 건드리지 않음
   - 각 HTML의 GIST_FILE_NAME/state/save/render/renderAll 등을 재사용
   - 먼저 CLIENT_ID를 입력하고, Drive에 현재 앱 데이터를 슬롯 방식으로 저장/불러오기
   - 기본 앱은 최대 5슬롯, LoRA Lab은 이미지 용량 보호를 위해 최대 3슬롯
*/
(function(){
  'use strict';

  const DRIVE_CLIENT_KEY='workshop_drive_client_id';
  const DRIVE_DEVICE_KEY='workshop_drive_device_name';
  const DEFAULT_DRIVE_CLIENT_ID='543112547778-f5mul1dqjc7gkcp9vb6ecspl1qme6b4e.apps.googleusercontent.com';
  const DRIVE_SCOPE='https://www.googleapis.com/auth/drive.appdata';
  const DRIVE_API='https://www.googleapis.com/drive/v3/files';
  const DRIVE_UPLOAD='https://www.googleapis.com/upload/drive/v3/files';
  const SLOT_MAX=5;

  let tokenClient=null;
  let accessToken='';
  let pendingAuthResolve=null;
  let inFlightAuthPromise=null;
  let loraDriveBusy=false;
  let genericDriveBusy=false;
  let driveRestoreBusy=false;
  let rgDriveRestoring=false;

  function q(sel){return document.querySelector(sel)}
  function safeToast(msg){
    try{ if(typeof toast==='function') toast(msg); else alert(msg); }
    catch(e){ alert(msg); }
  }
  // HTML 대화상자: OS confirm 창을 열지 않고 페이지 안에서 확인한다.
  let driveConfirmOpen=false;
  function driveConfirm(message,okLabel='확인'){
    if(driveConfirmOpen)return Promise.resolve(false);
    driveConfirmOpen=true;
    return new Promise(resolve=>{
      ensureStyles();
      const previousFocus=document.activeElement;
      const dialog=document.createElement('dialog');
      dialog.className='drive-confirm-dialog';
      dialog.setAttribute('aria-labelledby','drive-confirm-title');
      dialog.setAttribute('aria-describedby','drive-confirm-message');
      dialog.innerHTML='<h2 id="drive-confirm-title">Drive 확인</h2><div id="drive-confirm-message"></div><div class="drive-confirm-actions"><button type="button" data-choice="cancel">취소</button><button type="button" data-choice="ok">확인</button></div>';
      dialog.querySelector('#drive-confirm-message').textContent=message;
      const cancel=dialog.querySelector('[data-choice="cancel"]');
      const ok=dialog.querySelector('[data-choice="ok"]');
      ok.textContent=okLabel;
      let finished=false;
      function finish(answer){
        if(finished)return;
        finished=true;
        window.removeEventListener('keydown',onKey,true);
        dialog.close();dialog.remove();driveConfirmOpen=false;
        const target=previousFocus?.isConnected&&previousFocus.getClientRects().length?previousFocus:q('#drive-sync-open');
        target?.focus({preventScroll:true});
        resolve(answer);
      }
      function onKey(e){
        if(e.key==='Escape'){
          e.preventDefault();e.stopImmediatePropagation();finish(false);
        }else if(e.key==='Enter'){
          e.preventDefault();e.stopImmediatePropagation();finish(document.activeElement===ok);
        }else if(e.key==='Tab'){
          e.preventDefault();e.stopImmediatePropagation();
          (document.activeElement===cancel?ok:cancel).focus({preventScroll:true});
        }else if((e.ctrlKey||e.metaKey)&&['s','f'].includes(e.key.toLowerCase())){
          e.preventDefault();e.stopImmediatePropagation();
        }
      }
      cancel.onclick=()=>finish(false);ok.onclick=()=>finish(true);
      dialog.addEventListener('cancel',e=>{e.preventDefault();finish(false);});
      document.body.appendChild(dialog);
      window.addEventListener('keydown',onKey,true);
      dialog.showModal();
      cancel.focus({preventScroll:true});
    });
  }

  function appFileName(){
    try{ if(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME) return GIST_FILE_NAME.replace(/\.json$/,'')+'_drive.json'; }catch(e){}
    const title=(document.title||'workshop').replace(/[^a-z0-9가-힣_-]+/gi,'_').toLowerCase();
    return title+'_drive.json';
  }
  function appLabel(){
    try{ if(typeof GIST_FILE_NAME!=='undefined') return GIST_FILE_NAME.replace(/_data\.json$/,'').replace(/_/g,' '); }catch(e){}
    return document.title||'Workshop';
  }
  function nowIso(){return new Date().toISOString()}
  function jsonClone(v){return JSON.parse(JSON.stringify(v))}
  function deviceName(){
    let v='';try{v=localStorage.getItem(DRIVE_DEVICE_KEY)||'';}catch(_){}
    if(!v){
      const isMobile=/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent||'');
      v=isMobile?'mobile':'desktop';
      try{localStorage.setItem(DRIVE_DEVICE_KEY,v);}catch(_){}
    }
    return v;
  }

  function isLoRALabApp(){
    try{return typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME==='lora_lab_data.json';}
    catch(e){return false;}
  }
  function isResultGalleryApp(){
    try{return typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME==='result_gallery_data.json';}
    catch(e){return false;}
  }

  function byteSizeOfJson(obj){
    try{return new Blob([JSON.stringify(obj)]).size;}
    catch(e){return 0;}
  }

  function formatBytes(n){
    if(!n)return '0 KB';
    const u=['B','KB','MB','GB'];
    let i=0,x=n;
    while(x>=1024&&i<u.length-1){x/=1024;i++;}
    return `${x.toFixed(i?1:0)} ${u[i]}`;
  }

  function getDriveSlotMax(){
    // LoRA Lab · Result Gallery는 이미지 dataUrl이 커서 슬롯을 많이 누적하면
    // 같은 데이터라도 재저장 때 Invalid string length가 날 수 있다.
    // 그래서 이 두 앱은 Drive에 최신 백업 2개까지만 보존한다.
    return (isLoRALabApp()||isResultGalleryApp())?2:SLOT_MAX;
  }

  function getStateForDrive(){
    // Drive는 대용량 저장소로 쓰기 때문에 Result Gallery는 Gist와 달리 썸네일까지 보존한다.
    // Gist 쪽 stripStateForSync()는 그대로 두고, Drive에서만 전체 상태를 저장한다.
    try{
      if(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME==='result_gallery_data.json'){
        const cloned=jsonClone(state);
        if(Array.isArray(cloned.items)){
          cloned.items.forEach(it=>{
            if(it.thumb) it.thumbStripped=false;
          });
        }
        return cloned;
      }
    }catch(e){throw new Error('Result Gallery 상태를 Drive용으로 읽을 수 없어: '+e.message)}

    try{
      if(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME==='lora_lab_data.json'){
        return {cards: jsonClone(state.cards||[])};
      }
    }catch(e){}

    // 다른 앱은 기존처럼 현재 상태 전체를 저장한다.
    try{return jsonClone(state)}catch(e){throw new Error('현재 앱 상태를 읽을 수 없어: '+e.message)}
  }

  // ===== LoRA Lab 전용: 이미지 분리 저장 =====
  // 메인 파일엔 카드 메타 + 이미지 참조(imageFileId)만 담고,
  // 실제 이미지 dataUrl은 카드별 파일로 쪼개 저장해 V8 문자열 한계(~512MB)를 회피한다.
  // 기존 단일 백업 파일(appFileName)은 절대 건드리지 않아 롤백이 항상 가능하다(비파괴).
  function loraMainFileName(){
    const base=(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME) ? GIST_FILE_NAME.replace(/\.json$/,'') : 'lora_lab_data';
    return base+'_drive_v2.json';
  }
  function loraImgFileName(cardId){
    return 'lora_lab_img_'+String(cardId||'').replace(/[^a-zA-Z0-9_-]/g,'')+'.json';
  }
  // 내용 기반 고속 64비트급 해시(길이가 같고 내용이 다른 이미지도 구분)
  function loraContentHash(str){
    const s=String(str||'');
    let h1=0x811c9dc5,h2=0x01000193;
    for(let i=0;i<s.length;i++){
      const c=s.charCodeAt(i);
      h1=Math.imul(h1^c,0x01000193)>>>0;
      h2=Math.imul(h2^((c<<3)^i),0x85ebca6b)>>>0;
    }
    return h1.toString(16).padStart(8,'0')+h2.toString(16).padStart(8,'0');
  }
  // 이미지 세트 변경 감지용 시그니처(v2: id + 길이 + 내용 해시 조합).
  const loraSigHasImages=sig=>typeof sig==='string'&&sig.trim()!==''&&sig!=='v2:'&&sig!=='v1:';
  function loraCardImageSig(card){
    const imgs=Array.isArray(card&&card.images)?card.images:[];
    return 'v2:'+imgs.map(im=>(im&&im.id||'')+':'+(im&&im.dataUrl?im.dataUrl.length+':'+loraContentHash(im.dataUrl):'0:0')).join('|');
  }

  // 이미지는 불변 문자열 참조만 유지한다. 저장 중 편집과 분리하면서 전체 카드 JSON 생성을 피한다.
  function loraDriveSnapshot(cards){
    if(!Array.isArray(cards))throw new Error('LoRA 카드 목록을 읽지 못해 저장을 중단했어.');
    return cards.map((card,index)=>{
      if(!card||typeof card!=='object')throw new Error((index+1)+'번 LoRA 카드를 읽지 못했어.');
      const {images=[],representativeImage,rawMetadata,...fields}=card;
      if(!Array.isArray(images)||images.some(im=>!im||typeof im.dataUrl!=='string'||!im.dataUrl))
        throw new Error(loraCardLabel(card,index+1)+' · 로컬 이미지 데이터가 없거나 손상됐어.');
      const snapshot=jsonClone(fields);
      snapshot.images=images.map(({id,name,dataUrl,addedAt})=>({id,name,dataUrl,addedAt}));
      return snapshot;
    });
  }
  function loraLegacyMatches(card,images){
    if(!Array.isArray(images)||!images.length||!images.every(im=>im&&typeof im.dataUrl==='string'&&im.dataUrl))return false;
    const meta=card.imageMeta;
    if(Array.isArray(meta)&&(meta.length!==images.length||meta.some((m,i)=>m.id&&m.id!==images[i].id)))return false;
    const sig=card.imageSig||'';
    if(!sig)return true;
    const legacy=images.map(im=>(im.id||'')+':'+im.dataUrl.length).join('|');
    return sig===legacy||sig==='v1:'+legacy;
  }

  // 앱별 짧은 쓰기 구간만 조율한다. 백업과 별개인 임시 파일을 만들고 자신의 ID만 정리한다.
  // 중단된 작업은 Drive가 부여한 파일 생성 시각을 기준으로 만료시킨다.
  const DRIVE_COMMIT_TTL=10*60*1000;
  let activeDriveCommit=null;
  async function acquireDriveCommit(){
    const name='memo_commit_'+appFileName();
    const start=Date.now();
    const marker=await writeDriveFile(null,{kind:'memo-drive-commit',version:1},name);
    if(!marker?.id||marker.name!==name)throw new Error('Drive 저장 잠금을 확인할 수 없어 중단했어.');
    const release=async()=>{
      if(activeDriveCommit===check)activeDriveCommit=null;
      try{await driveFetch(DRIVE_API+'/'+encodeURIComponent(marker.id),{method:'DELETE'});}
      catch(_){console.warn('Drive 임시 잠금은 자동 만료됩니다.');}
    };
    const check=()=>{
      const elapsed=Date.now()-start;
      if(elapsed<0||elapsed>=DRIVE_COMMIT_TTL/2)throw new Error('Drive 저장 잠금 시간이 지나 중단했어. 목록을 확인하고 다시 저장해줘.');
    };
    const verify=async()=>{
      for(let attempt=0;attempt<3;attempt++){
        const files=await listDriveFilesByName(name);
        const own=files.find(f=>f.id===marker.id);
        if(!own){
          if(attempt===2)throw new Error('Drive에서 저장 잠금 파일을 확인하지 못했어. 잠시 후 다시 저장해줘.');
          await new Promise(resolve=>setTimeout(resolve,250));
          continue;
        }
        const created=Date.parse(own.createdTime);
        for(const other of files){
          if(other.id===marker.id)continue;
          const age=created-Date.parse(other.createdTime);
          if(!Number.isFinite(age)||age<DRIVE_COMMIT_TTL)
            throw new Error('다른 기기나 탭도 저장 중이라 중단했어. 작업이 끝나면 다시 저장해줘. 중단된 잠금은 10분 후 만료돼.');
        }
        check();
        return;
      }
    };
    try{
      await verify();
      activeDriveCommit=check;
      return {verify,release};
    }catch(e){await release();throw e;}
  }

  async function driveMainStamp(file,fromList=false){
    // 최초 관측값은 같은 목록 응답에서 얻는다. 쓰기 직전과 직후에는 ID로 다시 확인한다.
    const listed=fromList&&typeof rgDriveFileStamp==='function'&&rgDriveFileStamp(file);
    const stamp=file?(listed||await rgReadFileStamp(file.id)):'';
    if(file&&!stamp)throw new Error('Drive 메인 파일 변경 검증 정보를 받지 못해 덮어쓰기를 중단했어.');
    return stamp;
  }
  // 구버전은 잠금 없이 최신 파일 ID에 바로 쓴다. 현재 최신본은 절대로 쓰기 대상으로 선택하지 않는다.
  // 같은 이름의 직전 세대 중 이력이 최신본에 포함된 경우에만 교대로 쓴다.
  function driveCopyCovered(current,previous,maxSlots){
    if(!Array.isArray(previous)||!previous.length||previous.length>maxSlots)return false;
    return current.some((head,i)=>{
      if(!head||!head.savedAt||head.savedAt!==previous[0]?.savedAt)return false;
      const keep=Math.min(previous.length,maxSlots-i);
      return keep>0&&i+keep<=current.length&&previous.slice(0,keep).every((slot,j)=>rgJsonEqual(slot,current[i+j]));
    });
  }

  // 일부 초기 버전은 정렬 없이 첫 파일을 선택한다. 그 버전이 선택하는 ID도 재사용에서 제외한다.
  async function legacyDriveHeadId(name){
    const safe=String(name).replace(/'/g,"\\'");
    const params=new URLSearchParams({spaces:'appDataFolder',fields:'files(id,name,modifiedTime,size)',
      q:`name='${safe}' and 'appDataFolder' in parents and trashed=false`});
    const data=await (await driveFetch(DRIVE_API+'?'+params.toString())).json();
    if(!data.files?.[0]?.id)throw new Error('구버전 백업 위치를 확인하지 못해 저장을 중단했어.');
    return data.files[0].id;
  }
  // 중간 파일을 재사용하다 보면 보호한 파일과 겹치는 이력이 슬롯 한도 밖으로 밀려난다.
  // 이력이 확인된 파일 한 개만 기록하고, Drive에서 그 파일이 바뀌면 기록을 무효화한다.
  function isDriveRotationCopy(data,name){
    if(!data?.kind||!name||!Array.isArray(data.slots)||!data.slots.length)return false;
    if(isLoRALabApp())return data.kind==='lora-lab-drive-slots-split'&&data.version===2&&data.appFile===name;
    const app=typeof GIST_FILE_NAME!=='undefined'&&GIST_FILE_NAME?GIST_FILE_NAME:name;
    return data.kind==='workshop-drive-slots'&&data.version===1&&data.appFile===app;
  }
  function driveRotationSpare(data,name){
    return isDriveRotationCopy(data,name)?data.rotationSpare:null;
  }
  function matchesRotationSpare(spare,id,stamp){
    return !!(spare&&id&&stamp&&spare.id===id&&spare.stamp===stamp);
  }
  // 저장 직후 다시 읽어 비교한 사본만 이 창에서 재사용한다.
  // 복원은 항상 Drive에서 직접 읽고, 저장도 버전/체크섬/크기가 달라지면 다시 받는다.
  const verifiedDriveCopies=new Map();
  function rememberDriveCopy(file,data){
    verifiedDriveCopies.delete(file.id);
    const stamp=rgDriveFileStamp(file);
    if(!stamp||!(Number(file.size)>0&&Number(file.size)<=2*1024*1024))return;
    if(verifiedDriveCopies.size>=2)verifiedDriveCopies.delete(verifiedDriveCopies.keys().next().value);
    verifiedDriveCopies.set(file.id,{stamp,data});
  }
  async function listDriveCopiesForSave(name){
    // 두 사본이 모두 있으면 최신 목록과 각 ID의 변경 여부를 한꺼번에 조회한다.
    // 목록이 달라졌으면 일반 경로로 돌아가 내용을 읽은 뒤 쓰기 직전에 다시 확인한다.
    const ids=verifiedDriveCopies.size===2?[...verifiedDriveCopies.keys()]:[];
    const [files,...stamps]=await Promise.all([listDriveFilesByName(name),
      ...ids.map(id=>driveMainStamp({id}).catch(()=>''))]);
    const checked=new Map();
    if(ids.length===2&&files.length===2&&files.every(f=>{
      const stamp=rgDriveFileStamp(f);
      return stamp&&stamp===verifiedDriveCopies.get(f.id)?.stamp&&stamp===stamps[ids.indexOf(f.id)];
    })){
      for(const f of files)checked.set(f.id,rgDriveFileStamp(f));
    }
    for(const [id,copy] of verifiedDriveCopies){
      if(!files.some(f=>f.id===id&&rgDriveFileStamp(f)===copy.stamp))verifiedDriveCopies.delete(id);
    }
    return {files,checked};
  }
  function readDriveCopy(file,stamp){
    const copy=verifiedDriveCopies.get(file.id);
    if(copy&&copy.stamp===stamp)return copy.data;
    return readDriveFile(file.id);
  }
  // 창을 새로 열었을 때 작은 LoRA 메인 두 개를 함께 읽는다. 재조회로 대상이
  // 바뀌면 이 요청의 읽기 결과도 폐기한다. 손상된 후보와 최신본의 오류는 따로 처리한다.
  async function loraSaveReader(files){
    if(files.length!==2||!files.every(f=>rgDriveFileStamp(f)&&Number(f.size)<=2*1024*1024))return readDriveCopy;
    const results=await Promise.allSettled(files.map(f=>readDriveCopy(f,rgDriveFileStamp(f))));
    return (file,stamp)=>{
      const i=files.findIndex(f=>f.id===file.id&&rgDriveFileStamp(f)===stamp);
      if(i<0)return readDriveCopy(file,stamp);
      if(results[i].status==='rejected')throw results[i].reason;
      return results[i].value;
    };
  }
  async function driveRotationTarget(name,file,stamp,slots,maxSlots,spare,files,readLocal=null){
    if((files[0]?.id||'')!==(file?.id||''))throw new Error('백업 목록이 바뀌어 저장을 중단했어. 다시 저장해줘.');
    const legacyId=!readLocal&&files.length>1?await legacyDriveHeadId(name):'';
    // 정렬 방식에 따라 최신본과 구버전이 읽는 파일이 다르면 한 세대를 더 거쳐 겹치는 이력을 확인한다.
    let covered=slots,nextSpare=null,plan={target:null,stamp};
    for(const candidate of files.slice(1)){
      if(!candidate.id||candidate.id===file.id)continue;
      const before=await driveMainStamp(candidate,true);
      let data;
      try{data=readLocal?await readLocal(candidate,before):await readDriveFile(candidate.id);}
      catch(e){if(e instanceof SyntaxError||e.rgSlotCorrupt)continue;throw e;}
      if(!isDriveRotationCopy(data,name)||data.slots.length>maxSlots)continue;
      if(!driveCopyCovered(slots,data.slots,maxSlots)&&!driveCopyCovered(covered,data.slots,maxSlots)&&
         !matchesRotationSpare(spare,candidate.id,before))continue;
      covered=data.slots;
      if(candidate.id!==legacyId)plan={target:candidate,previousStamp:before,stamp};
      else nextSpare={id:candidate.id,stamp:before};
    }
    if(nextSpare)plan.spare=nextSpare;
    return plan;
  }
  async function publishDriveSlots(commit,name,source,plan,payload,checked,write=writeDriveFile){
    const {target,previousStamp,stamp}=plan;
    if(commit){
      await commit.verify();
      const [legacyId,head]=await Promise.all([target?legacyDriveHeadId(name):'',findDriveFileByName(name)]);
      if((target&&target.id===legacyId)||(head?.id||'')!==(source?.id||''))
        throw new Error('백업 목록이 변경됐어. 목록을 확인하고 다시 저장해줘.');
    }
    // 같은 저장 요청에서 이미 ID로 확인한 경우만 조회를 생략한다.
    const freshStamp=file=>checked?.get(file?.id)||driveMainStamp(file);
    const [headStamp,targetStamp]=await Promise.all([freshStamp(source),freshStamp(target)]);
    if(headStamp!==stamp||(target&&targetStamp!==previousStamp))
      throw new Error('다른 창이나 기기에서 백업을 변경해 저장을 중단했어. 목록을 확인하고 다시 저장해줘.');
    const written=await write(target?.id||null,payload,name);
    if(!written?.id||(target&&written.id!==target.id))throw new Error('새 백업 파일을 확인할 수 없어. 목록을 다시 확인해줘.');
    const [rb,files]=commit?[await readDriveFile(written.id),await listDriveFilesByName(name)]
      :await Promise.all([readDriveFile(written.id),listDriveFilesByName(name)]);
    if(!rgJsonEqual(rb,payload))throw new Error('저장 후 백업 내용이 변경됐어. 목록을 다시 확인해줘.');
    const saved=files.find(f=>f.id===written.id);
    if(!saved)throw new Error('저장 결과가 목록에 없어. 잠시 후 다시 확인해줘.');
    const previous=source&&files.find(f=>f.id===source.id);
    const concurrent=files[0].id!==written.id||(source&&(commit?await driveMainStamp(source):await driveMainStamp(previous,true))!==stamp);
    if(!commit){
      const current=rgDriveFileStamp(saved),uploaded=rgDriveFileStamp(written);
      if(current&&uploaded&&current!==uploaded)throw new Error('저장한 파일이 다시 변경됐어. 목록을 확인해줘.');
      if(!concurrent&&current&&current===uploaded)rememberDriveCopy(written,rb);
    }
    return {written,rb,note:concurrent?'\n⚠ 동시에 저장된 다른 파일이 있어. 불러오기에서 두 저장본을 확인해줘.':''};
  }

  async function driveMergeBeforeWrite(find,file,stamp,slots,maxSlots,spare){
    for(let round=1;round<=3;round++){
      // 잠금을 얻은 뒤 읽은 최신 목록을 회전 후보 검증에도 사용한다.
      const found=await find(),files=Array.isArray(found)?found:[found].filter(Boolean);
      const cur=files[0],st=await driveMainStamp(cur,true);
      if((cur?.id||'')===(file?.id||'')&&st===stamp)return {file,slots,stamp,spare,files};
      if(round>=3)throw new Error('다른 기기에서 백업이 계속 갱신돼 덮어쓰기를 중단했어. 잠시 후 다시 저장해줘.');
      if(!cur||maxSlots<=1)throw new Error('다른 기기에서 백업을 변경하거나 삭제해 저장을 중단했어.');
      const latest=await readDriveFile(cur.id);
      if(!Array.isArray(latest?.slots))throw new Error('변경된 Drive 백업을 읽지 못해 저장을 중단했어.');
      file=cur;stamp=st;slots=latest.slots;
      spare=driveRotationSpare(latest,cur.name);
    }
  }
  // LoRA와 일반 앱은 별도 DB를 사용한다. 요청 성공이 아닌 트랜잭션 완료까지 기다린다.
  async function openDriveResumeStore(name){
    const storeName='checkpoints';
    const db=await new Promise((resolve,reject)=>{
      const req=indexedDB.open(name,1);
      let blocked=false;
      req.onblocked=()=>{blocked=true;reject(new Error('다른 창에서 재개 정보를 사용 중이야.'));};
      req.onupgradeneeded=()=>{
        if(blocked){req.transaction.abort();return;}
        req.result.createObjectStore(storeName,{keyPath:'id'});
      };
      req.onerror=()=>reject(req.error);
      req.onsuccess=()=>{
        const conn=req.result;
        if(blocked){conn.close();return;}
        conn.onversionchange=()=>conn.close();
        resolve(conn);
      };
    });
    function transact(mode,run){
      return new Promise((resolve,reject)=>{
        const tx=db.transaction(storeName,mode);
        let req;
        tx.oncomplete=()=>resolve(req?.result);
        tx.onabort=()=>reject(tx.error||new Error('재개 정보 처리 취소'));
        try{req=run(tx.objectStore(storeName));}
        catch(e){tx.abort();reject(e);}
      });
    }
    return {transact,close:()=>db.close()};
  }
  // LoRA는 업로드마다 새로 생성하는 파일 ID로 한 번만 기록한다. 메인 파일 ID는 교대하므로 키로 쓰지 않는다.
  async function openLoraCheckpoints(files){
    const db=await openDriveResumeStore('loraLab.driveResume.db');
    const {transact}=db;
    const byCard=new Map(),owned=new Set(),known=new Set();
    try{
      for(const entry of await transact('readonly',s=>s.getAll())){
        if(typeof entry?.id!=='string'||!entry.id)continue;
        known.add(entry.id);
        if(!entry.stamp||files.__files.get(entry.id)?.name!==entry.name||files.__stamps.get(entry.id)!==entry.stamp)continue;
        if(!byCard.has(entry.cardId))byCard.set(entry.cardId,[]);
        byCard.get(entry.cardId).push(entry);
        owned.add(entry.id);
      }
    }catch(e){db.close();throw e;}
    return {
      known,
      candidates:cardId=>byCard.get(cardId)||[],
      async add(entry){
        await transact('readwrite',s=>s.add(entry));
        owned.add(entry.id);
      },
      async finish(cards){
        // 검증된 카드에 한해 시작 시 확인한 기록과 직접 추가한 기록만 정리한다.
        // ID는 새 파일마다 고유하므로 저장 도중 다른 창이 추가한 값은 포함되지 않는다.
        const ids=new Set();
        for(const card of cards){
          if(owned.has(card.imageFileId))ids.add(card.imageFileId);
          for(const entry of byCard.get(card.id)||[])ids.add(entry.id);
        }
        if(ids.size)await transact('readwrite',s=>{for(const id of ids)s.delete(id);});
      },
      close:()=>db.close()
    };
  }

  // 저장 형식과 기존 v2 서명은 그대로 두고, 재개 후보만 이미지 내용과 소유 카드까지 대조한다.
  async function loraCheckpointHashes(images){
    if(!globalThis.crypto?.subtle)return null;
    const hashes=[];
    for(const im of images)hashes.push([im.id,im.name,im.addedAt,await rgSha256(im.dataUrl)]);
    return hashes;
  }
  async function loraCheckpointProof(entry,hashes){
    if(!hashes)return '';
    return rgSha256(JSON.stringify([entry.cardId,entry.id,entry.name,entry.stamp,entry.sig,hashes]));
  }
  function loraCardLabel(card,number){
    const clean=value=>String(value||'').replace(/[\r\n\t]+/g,' ').slice(0,160);
    return number+'번 · '+(clean(card?.title)||clean(card?.fileName)||'제목 없음')+' (ID '+(clean(card?.id)||'없음')+')';
  }
  function loraFailureReason(error){
    const status=Number(error?.status),reason=String(error?.reason||'');
    const code=Number.isInteger(status)&&status>0?'HTTP '+status:'';
    const hint=reason==='storageQuotaExceeded'?'Drive 저장공간을 확인해줘.':
      status===401?'Drive에 다시 연결해줘.':
      status===429||/rateLimitExceeded/i.test(reason)?'요청 한도에 걸렸어. 잠시 후 다시 시도해줘.':
      status>=500?'Drive 서버 오류야. 잠시 후 다시 시도해줘.':
      rgIsNetError(error)?'네트워크 연결을 확인해줘.':'';
    // 서버 오류는 텍스트로만 표시한다. 인증값, URL, 이미지 데이터는 내역에서 제외한다.
    const detail=[code,reason,error?.message||String(error||'원인 확인 불가'),hint].filter(Boolean).join(' · ');
    return detail.replace(/(?:https?:\/\/|data:image\/|Bearer\s+|ya29\.|(?:access_token|refresh_token|upload_id)=)\S+/gi,'[생략]')
      .replace(/[\r\n\t]+/g,' ').slice(0,480);
  }
  function loraUploadCandidates(files){
    const grouped=new Map();
    for(const file of files.values()){
      const match=/^(lora_lab_img_[a-zA-Z0-9_-]*_[a-f0-9]{16}_)[a-z0-9]+\.json$/.exec(file.name);
      if(!match)continue;
      if(!grouped.has(match[1]))grouped.set(match[1],[]);
      grouped.get(match[1]).push(file);
    }
    return grouped;
  }

  // 메인이나 재개 기록 없이 남은 파일은 이름만으로 채택하지 않는다.
  // 이전 버전도 multipartBody에 같은 JSON을 썼다. Drive SHA-256이 없으면 본문을 직접 대조한다.
  async function findLoraUploadedFile(candidates,payload,excluded){
    let digest='';
    for(const file of candidates||[]){
      if(excluded.has(file.id))continue;
      let stamp=rgDriveFileStamp(file);
      try{
        if(stamp&&globalThis.crypto?.subtle&&/^[a-f0-9]{64}$/i.test(file.sha256Checksum||'')){
          if(!digest)digest=await rgSha256(JSON.stringify(payload));
          if(digest!==file.sha256Checksum.toLowerCase())continue;
        }else{
          stamp=stamp||await rgReadFileStamp(file.id,true);
          if(!stamp)throw new Error('기존 이미지의 버전 정보를 확인하지 못했어.');
          let data;
          try{data=await readDriveFile(file.id,undefined,true);}
          catch(e){
            if(e instanceof SyntaxError||e.rgSlotCorrupt)continue;
            throw e;
          }
          if(await rgReadFileStamp(file.id,true)!==stamp)throw new Error('비교 중에 Drive 이미지가 변경됐어.');
          if(!rgJsonEqual(data,payload))continue;
        }
        return {id:file.id,name:file.name,stamp};
      }catch(e){
        if(e.status===404)continue;
        throw e;
      }
    }
    return null;
  }

  async function uploadDriveSlotLoRA(localLock=false){
    if(typeof window!=='undefined'&&window.__memoStorageLocked){setStatus('저장소 불러오기가 완료되지 않았거나 실패해서 Drive 저장을 막았어. 새로고침 후 다시 시도해줘.','err');return;}
    if(loraDriveBusy||driveRestoreBusy){setStatus('현재 Drive 작업이 끝날 때까지 기다려줘.','loading');return;}
    loraDriveBusy=true;
    let commit,checkpoints,mainStarted=false;
    let uploaded=0,skipped=0,resumed=0,recorded=0,recovered=0;
    const failures=[],newCards=[],found=[];
    let activeCard='',phase='';
    const counts=()=>`신규/갱신 ${uploaded} · 기존 백업 재사용 ${skipped}\n중단 전 작업 재사용 ${resumed}카드 · Drive에서 일치 파일 발견 ${recovered}카드`;
    const failed=(e)=>failures.push(activeCard+'\n'+phase+' · '+loraFailureReason(e));
    const retryHint='같은 브라우저에서 ‘Drive에 저장’을 다시 누르면 확인된 카드부터 재사용해.';
    try{
      setStatus('Drive 저장 중... (이미지 분리 저장)','loading');
      const cards=loraDriveSnapshot(state?.cards);
      if(typeof saveCardsToIndexedDBNow==='function') await saveCardsToIndexedDBNow();
      else if(typeof save==='function'){const ok=await save();if(ok===false)throw new Error('로컬 저장에 실패했어.');}

      const mainName=loraMainFileName();

      // 기존 v2 메인 파일에서 이전 슬롯/이미지 참조를 읽어온다(읽기 실패 시 빈 배열 덮어쓰기 금지!).
      let prevSlots=[],spare=null;
      // 이미지와 메인 파일은 독립 조회한다. 이전 슬롯 내용은 검증된 메인과 버전이 같을 때만 재사용한다.
      const [copies,images]=localLock?await Promise.all([
        listDriveCopiesForSave(mainName),listDriveFilesByPrefix('lora_lab_img_',true)
      ]):[{},null];
      let {files,checked}=copies;
      const mainFile=localLock?files[0]:await findDriveFileByName(mainName);
      let targetMainFile=mainFile;
      const origMainStamp=await driveMainStamp(targetMainFile,true);
      const readLocal=localLock?await loraSaveReader(files):null;
      if(mainFile){
        try{
          const d=readLocal?await readLocal(mainFile,origMainStamp):await readDriveFile(mainFile.id);
          if(!d||typeof d!=='object'||!Array.isArray(d.slots)){
            const ok=await driveConfirm('기존 LoRA Lab Drive 백업 형식을 읽을 수 없어.\n지금 내용으로 새로 덮어쓸까? 이전 슬롯은 사라져.');
            if(!ok){setStatus('저장을 취소했어. 기존 Drive 백업은 그대로야.','err');return;}
            prevSlots=[];
          }else{
            prevSlots=d.slots;
            spare=driveRotationSpare(d,mainName);
          }
        }catch(e){
          if(rgIsTransientOrAuthError(e)){
            throw new Error('기존 Drive 백업을 읽지 못해 저장을 중단했어. 기존 백업은 그대로야: '+(e.message||e));
          }
          const ok=await driveConfirm('기존 LoRA Lab Drive 백업이 손상되어 읽을 수 없어.\n지금 내용으로 새로 덮어쓸까? 이전 슬롯은 사라져.');
          if(!ok){setStatus('저장을 취소했어. 기존 Drive 백업은 그대로야.','err');return;}
          prevSlots=[];
        }
      }
      const prevRef=Object.create(null);
      const prevTop=prevSlots[0];
      if(prevTop && Array.isArray(prevTop.cards)){
        prevTop.cards.forEach(c=>{ if(c&&c.id) prevRef[c.id]={imageFileId:c.imageFileId||'', sig:c.imageSig||'', imageStamp:c.imageStamp||''}; });
      }

      // 이미지 파일 목록을 한 번에 조회해 실제 존재하는 파일 ID 집합을 확보한다.
      // 목록 조회 실패 시 존재 여부를 추측하지 않고 안전하게 중단한다.
      setStatus('Drive 이미지 목록 확인 중...','loading');
      let map;
      try{
        map=images||await listDriveFilesByPrefix('lora_lab_img_',true);
      }catch(e){
        throw new Error('Drive 이미지 파일 목록을 확인하지 못해 저장을 중단했어. '+loraFailureReason(e));
      }

      const imgStamps=map&&map.__stamps instanceof Map?map.__stamps:null;
      try{checkpoints=await openLoraCheckpoints(map);}
      catch(e){throw new Error('LoRA 재개 정보를 읽지 못했어. 데이터를 지우지 말고 다시 시도해줘. '+e.message);}
      const reserved=new Set(Object.values(prevRef).map(c=>c.imageFileId).filter(Boolean));
      const excluded=new Set([...reserved,...checkpoints.known]);
      const candidates=loraUploadCandidates(map.__files);
      let idx=0;
      const total=cards.length;
      const mainCards=[];
      for(const card of cards){
        idx++;
        activeCard=loraCardLabel(card,idx);
        phase='로컬 이미지 확인';
        setStatus(`카드 확인 중 (${idx}/${total})\n${counts()}\n재개 정보 기록 ${recorded}카드 · 실패 ${failures.length}카드\n${activeCard}`,'loading');
        const imgs=Array.isArray(card.images)?card.images.filter(im=>im&&im.dataUrl):[];
        const sig=loraCardImageSig(card);
        // 이미지/무거운 레거시 필드를 제외한 메타만 복사
        const meta={};
        for(const k in card){
          if(k==='images'||k==='representativeImage'||k==='rawMetadata') continue;
          meta[k]=card[k];
        }
        meta.imageMeta=imgs.map(im=>({id:im.id,name:im.name,addedAt:im.addedAt}));
        meta.imagesStripped=true;
        meta.imageSig=sig;
        delete meta.imageStamp;

        if(imgs.length===0){ meta.imageFileId=''; mainCards.push(meta); continue; }

        const prev=prevRef[card.id];
        const prevExists=!!(prev?.imageFileId&&map.__files.has(prev.imageFileId));
        const curImgStamp=(prevExists&&imgStamps&&imgStamps.get(prev.imageFileId))||'';
        let reusable=false,reuseStamp='';
        if(prevExists&&prev.sig===sig&&prev.imageStamp&&curImgStamp&&curImgStamp===prev.imageStamp){
          reusable=true;reuseStamp=curImgStamp;
        }else if(prevExists&&prev.sig===sig&&!prev.imageStamp){
          phase='기존 백업 이미지 확인';
          try{
            const imgData=await readDriveFile(prev.imageFileId,undefined,true);
            if(imgData&&typeof imgData==='object'&&!Array.isArray(imgData)&&
              (imgData.kind==null||imgData.kind==='lora-lab-card-images')&&
              (imgData.cardId==null||String(imgData.cardId)===String(card.id))&&
              Array.isArray(imgData.images)&&imgData.images.length===imgs.length&&
              imgData.images.every(im=>im&&typeof im==='object'&&!Array.isArray(im)&&typeof im.dataUrl==='string'&&im.dataUrl.length>0)&&
              loraCardImageSig({images:imgData.images})===sig&&
              (!curImgStamp||await rgReadFileStamp(prev.imageFileId)===curImgStamp)){
              reusable=true;reuseStamp=curImgStamp;
            }
          }catch(e){
            if(e.status!==404&&!(e instanceof SyntaxError)&&!e.rgSlotCorrupt)throw e;
          }
        }
        if(reusable){
          meta.imageFileId=prev.imageFileId;
          if(reuseStamp)meta.imageStamp=reuseStamp;
          mainCards.push(meta);skipped++;continue;
        }
        const prefix=loraImgFileName(card.id).replace(/\.json$/,'')+'_'+loraContentHash(sig)+'_';
        const imgPayload={version:1,kind:'lora-lab-card-images',cardId:card.id,images:imgs};
        phase='재개 기록 확인';
        const hashes=await loraCheckpointHashes(imgs);
        let done=null;
        for(const entry of checkpoints.candidates(card.id)){
          if(entry.sig!==sig||reserved.has(entry.id)||typeof entry.name!=='string'||!entry.name.startsWith(prefix))continue;
          const proof=await loraCheckpointProof(entry,hashes);
          if(proof&&entry.proof){
            if(entry.proof!==proof)continue;
          }else{
            // WebCrypto가 없는 환경에서는 파일 본문과 최신 버전을 직접 확인한다.
            const data=await readDriveFile(entry.id,undefined,true);
            if(!rgJsonEqual(data,imgPayload)||await rgReadFileStamp(entry.id,true)!==entry.stamp)continue;
          }
          done=entry;break;
        }
        if(done){
          meta.imageFileId=done.id;meta.imageStamp=done.stamp;reserved.add(done.id);
          found.push({file:done,card:activeCard});
          mainCards.push(meta);resumed++;continue;
        }
        phase='Drive의 미기록 이미지 확인';
        const match=await findLoraUploadedFile(candidates.get(prefix),imgPayload,excluded);
        if(match){
          excluded.add(match.id);
          const entry={...match,cardId:card.id,sig};
          phase='확인한 이미지의 재개 정보 기록';
          entry.proof=await loraCheckpointProof(entry,hashes);
          await checkpoints.add(entry);
          meta.imageFileId=match.id;meta.imageStamp=match.stamp;
          found.push({file:match,card:activeCard});
          mainCards.push(meta);recovered++;recorded++;continue;
        }
        // 변경된 이미지는 이전 슬롯의 이미지 파일을 덮어쓰지 않도록 새 불변 파일로 저장한다.
        const imgName=prefix+Date.now().toString(36)+'.json';
        let written;
        phase='이미지 업로드';
        try{
          written=await writeDriveFile(null,imgPayload,imgName);
          if(!written?.id||written.name!==imgName)throw new Error('이미지 파일 확인 실패');
        }catch(e){
          failed(e);
          if(e.status===401||e.status===429||/^(storageQuotaExceeded|userRateLimitExceeded|rateLimitExceeded)$/.test(e.reason||''))break;
          continue;
        }
        const newStamp=rgDriveFileStamp(written);
        uploaded++;
        if(newCards.length<5)newCards.push(activeCard);
        phase='업로드 결과 확인';
        if(!newStamp)throw new Error('업로드한 이미지의 변경 정보를 확인하지 못해 재개 기록을 남길 수 없어.');
        const entry={cardId:card.id,id:written.id,name:imgName,stamp:newStamp,sig};
        phase='업로드 재개 정보 기록';
        try{
          entry.proof=await loraCheckpointProof(entry,hashes);
          await checkpoints.add(entry);
        }catch(e){throw new Error('방금 올린 카드의 재개 정보를 기록하지 못했어. '+e.message);}
        recorded++;
        meta.imageFileId=written.id;meta.imageStamp=newStamp;mainCards.push(meta);
      }

      // 이미지 업로드가 하나라도 실패하면 메인 파일을 새로 쓰지 않고 중단한다.
      // 로컬 원본과 기존 백업이 그대로 남으므로 데이터는 안전하다.
      activeCard='';
      if(failures.length){
        setStatus(`이미지 ${failures.length}개 카드 업로드에 실패해서 저장을 멈췄어.\n${counts()}\n로컬 원본과 기존 백업은 그대로야. ${retryHint}\n\n${failures.join('\n\n')}`,'err');
        return;
      }

      // 대량 확인 중 사라지거나 바뀐 파일을 메인에 연결하지 않는다. 카드마다 다시 받지 않고 목록으로 대조한다.
      if(found.length){
        setStatus('재사용할 이미지 최종 확인 중…\n'+counts(),'loading');
        const latest=await listDriveFilesByPrefix('lora_lab_img_',true);
        phase='재사용할 이미지 최종 확인';
        for(const {file,card} of found){
          activeCard=card;
          if(latest.__files.get(file.id)?.name!==file.name||
            (latest.__stamps.get(file.id)||await rgReadFileStamp(file.id,true))!==file.stamp)
            throw new Error('확인 중 Drive 이미지가 변경되거나 사라졌어.');
        }
        activeCard='';
      }
      const maxSlots=getDriveSlotMax();
      const currentSlot={savedAt:nowIso(),device:deviceName(),app:appLabel(),cards:mainCards};
      let stamp=origMainStamp;
      // 이미지 쓰기 또는 구형 이미지 확인을 거쳤다면 메인도 다시 확인한다.
      if(!localLock||uploaded||resumed||recovered||(mainFile&&!prevSlots.length)||cards.some(c=>c.images.length&&!prevRef[c.id]?.imageStamp)){
        if(!localLock)commit=await acquireDriveCommit();
        checked=null;
        ({file:targetMainFile,slots:prevSlots,stamp,spare,files}=await driveMergeBeforeWrite(()=>listDriveFilesByName(mainName),targetMainFile,origMainStamp,prevSlots,maxSlots,spare));
      }
      const plan=await driveRotationTarget(mainName,targetMainFile,stamp,prevSlots,maxSlots,spare,files,readLocal);
      const slots=[currentSlot, ...prevSlots].slice(0,maxSlots);

      const payload={version:2,kind:'lora-lab-drive-slots-split',appFile:mainName,updatedAt:nowIso(),slots};
      if(plan.spare)payload.rotationSpare=plan.spare;
      const approx=byteSizeOfJson(payload);
      setStatus(`메인 파일 저장 중...\n메인 크기: ${formatBytes(approx)} (이미지 제외)\n${counts()}`,'loading');

      mainStarted=true;
      const {written:writtenMain,rb,note}=await publishDriveSlots(commit,mainName,targetMainFile,plan,payload,checked);

      // read-back 검증: 메인을 다시 읽어 카드 수·이미지 참조 수가 기대값과 정확히 일치하는지 확인한다.
      const expectedRefCount=mainCards.filter(c=>c.imageFileId).length;
      const expectedCardCount=mainCards.length;
      const rbCards=(rb&&Array.isArray(rb.slots)&&rb.slots[0]&&Array.isArray(rb.slots[0].cards))?rb.slots[0].cards:null;
      if(!rbCards||rbCards.length!==expectedCardCount){
        throw new Error(`저장 후 재검증 실패: 카드 수 불일치 (기대 ${expectedCardCount} · 확인 ${rbCards?rbCards.length:'없음'})`);
      }
      const refCount=rbCards.filter(c=>c&&c.imageFileId).length;
      if(refCount!==expectedRefCount){
        throw new Error(`저장 후 재검증 실패: 이미지 참조 수 불일치 (기대 ${expectedRefCount} · 확인 ${refCount})`);
      }
      const verifyMsg=`\n검증 OK · 카드 ${rbCards.length}개 · 이미지 참조 ${refCount}개 일치`;

      let cleanupNote='';
      try{await checkpoints.finish(rbCards);}
      catch(_){cleanupNote='\n저장은 완료됐지만 재개 기록은 정리하지 못했어. 다음 저장 때 다시 시도할게.';}
      const added=uploaded&&uploaded<=newCards.length?'\n이번에 올린 카드\n'+newCards.join('\n'):'';
      setStatus(`Drive 저장 완료! (분리 저장)\n${counts()}${added}\n메인: ${writtenMain.name}\n슬롯: ${slots.length}개 · 메인 ${formatBytes(approx)}${verifyMsg}${note}${cleanupNote}`,'ok');
      safeToast('☁️ Drive 분리 저장 완료');
    }catch(e){
      if(activeCard)failed(e);
      setStatus('Drive 저장 실패'+(activeCard?'':': '+loraFailureReason(e))+(mainStarted?'\n백업 목록에서 저장 결과를 확인해줘.':'\n기존 슬롯은 변경하지 않았어.')+
        (uploaded||resumed||recovered||activeCard?'\n'+counts()+'\n'+retryHint:'')+
        (failures.length?'\n\n'+failures.join('\n\n'):''),'err');
    }finally{
      checkpoints?.close();
      if(commit)await commit.release();
      loraDriveBusy=false;
      const log=q('#lora-drive-last-errors');
      if(log&&failures.length){
        log.querySelector('summary').textContent='최근 카드 실패 내역 · '+failures.length+'개 · '+new Date().toLocaleString('ko-KR');
        log.querySelector('div').textContent=failures.join('\n\n');
        log.open=false;log.hidden=false;
      }
    }
  }

  // 복원 전용. 같은 창에서 통신 중단 후 다시 선택할 때만 사용한다.
  // 이미지 본문은 재조립 중인 객체와 공유하고 디스크나 Drive에는 별도로 쓰지 않는다.
  let interruptedRestore=null;
  function clearInterruptedRestore(){
    if(interruptedRestore)clearTimeout(interruptedRestore.timer);
    interruptedRestore=null;
  }
  async function restoreDriveImages(jobs,kind,accept,report){
    if(!jobs.length){clearInterruptedRestore();return;}
    const prior=interruptedRestore?.kind===kind?interruptedRestore.rows:null;
    let stamps=null;
    // 구형 슬롯에는 파일 버전이 없다. 목록에서 버전을 얻지 못하면 해당 파일은 다시 받는다.
    if(prior||jobs.some(j=>!j.item.imageStamp)){
      const files=kind==='rg'?await rgExistingImageIds():await listDriveFilesByPrefix('lora_lab_img_');
      stamps=kind==='rg'?files.stamps:files.__stamps;
    }
    const rows=new Map();
    let resumed=0,halted=false;
    const read=async job=>{
      const {imageFileId:id,id:owner,imageSig:sig,imageStamp}=job.item;
      const stamp=stamps?stamps.get(id):imageStamp;
      const cached=prior?.get(id);
      if(cached&&stamp&&cached.stamp===stamp&&cached.owner===owner&&cached.sig===sig){
        resumed++;
        return cached;
      }
      for(let attempt=0;;attempt++){
        try{return {owner,sig,stamp,data:await readDriveFile(id)};}
        catch(e){
          const retry=e?.status===408||e?.status===429||(e?.status>=500&&e.status<600)||rgIsNetError(e);
          if(!retry||attempt>=2){halted=true;throw e;}
          if(halted)throw e;
          await new Promise(resolve=>setTimeout(resolve,attempt?2000:750));
          if(halted)throw e;
        }
      }
    };
    // 네트워크만 최대 세 개 병렬로 실행한다. 검증, 썸네일 기록, 카드 적용 순서는 그대로다.
    for(let i=0;i<jobs.length;i+=3){
      const group=jobs.slice(i,i+3);
      report(group[0],i,jobs.length,resumed);
      const results=await Promise.allSettled(group.map(read));
      let failure=null;
      for(let j=0;j<group.length;j++){
        const result=results[j],job=group[j],id=job.item.imageFileId;
        if(result.status==='rejected'){
          if(!failure||result.reason?.status===401)failure=result.reason;
          continue;
        }
        // 중단 전에 검증을 마친 파일도 재시도 때 다시 동일한 검증을 통과해야 한다.
        await accept(job,result.value.data);
        if(result.value.stamp)rows.set(id,result.value);
      }
      if(failure){
        if(prior)for(const [id,row] of prior)if(!rows.has(id)&&stamps.get(id)===row.stamp)rows.set(id,row);
        clearInterruptedRestore();
        if(rows.size){
          const timer=setTimeout(clearInterruptedRestore,60*60*1000);
          timer?.unref?.();
          interruptedRestore={kind,rows,timer};
        }
        const hint=rows.size?'\\n이 창을 열어 둔 채 연결을 확인하고 1시간 안에 같은 슬롯을 다시 선택하면 확인된 파일부터 이어받아.':'';
        throw new Error('이미지 복원을 중단했어. 기존 로컬 데이터는 그대로야. '+(failure.message||failure)+hint);
      }
    }
    clearInterruptedRestore();
  }

  async function applyDriveStateLoRA(slot,opts){
    try{if(typeof window!=='undefined')window.loraDriveRestoreBusy=true;}catch(_){}
    try{
    const startCardsRef=state.cards;
    const fastHash64=str=>{
      let h1=0x811c9dc5,h2=0x01000193;
      for(let i=0;i<str.length;i++){
        const c=str.charCodeAt(i);
        h1=Math.imul(h1^c,0x01000193)>>>0;
        h2=Math.imul(h2^((c<<3)^i),0x85ebca6b)>>>0;
      }
      return h1.toString(16).padStart(8,'0')+h2.toString(16).padStart(8,'0');
    };
    const digestList=list=>{
      try{
        const s=JSON.stringify(Array.isArray(list)?list:[],(k,v)=>typeof v==='string'&&v.length>256?'#s:'+v.length+':'+fastHash64(v):v);
        return s.length+':'+fastHash64(s);
      }catch(_){return '';}
    };
    const startCardsSig=digestList(state.cards);
    const readLoraRevSafe=()=>{try{return typeof localStorage!=='undefined'?(localStorage.getItem(typeof LORA_REV_KEY==='string'?LORA_REV_KEY:'lora_lab_rev_v1')||''):'';}catch(_){return '';}};
    const startRev=(opts&&Object.prototype.hasOwnProperty.call(opts,'expectedStartRev'))?opts.expectedStartRev:readLoraRevSafe();
    if(readLoraRevSafe()!==startRev)throw new Error('Drive 복원 확인 중 다른 탭에서 LoRA 데이터가 변경돼 덮어쓰기를 중단했어. 새로고침 후 다시 확인해줘.');
    const cards=(slot&&Array.isArray(slot.cards))?slot.cards:null;
    if(!cards) throw new Error('LoRA Lab Drive 슬롯 형식이 올바르지 않아 복원을 중단했어.');
    if(cards.some(c=>!c||typeof c!=='object'||Array.isArray(c))){
      throw new Error('LoRA Lab Drive 슬롯에 손상된 카드 항목이 있어 복원을 중단했어.');
    }
    // 복원 전, 현재 로컬 카드에서 cardId -> {images, sig, rawMetadata} 맵과 파일명 기반 rawMetadata 백업 맵을 만든다.
    // v2 내용 해시 시그니처가 정확히 일치할 때만 로컬 이미지를 재사용하고, Drive에 빠진 rawMetadata도 보존한다.
    const localMap=Object.create(null);
    const localRawByFile=Object.create(null);
    const legacyCandidates=[],pending=[];
    const curCards=(state&&Array.isArray(state.cards))?state.cards:[];
    curCards.forEach(lc=>{
      if(!lc||typeof lc!=='object')return;
      const hasRaw=lc.rawMetadata&&typeof lc.rawMetadata==='object'&&Object.keys(lc.rawMetadata).length>0;
      if(lc.id) localMap[lc.id]={images:Array.isArray(lc.images)?lc.images:[], sig:loraCardImageSig(lc), rawMetadata:hasRaw?lc.rawMetadata:null};
      if(hasRaw&&lc.fileName){const fk=lc.fileName+'|'+(lc.fileSize||0);if(!localRawByFile[fk])localRawByFile[fk]=lc.rawMetadata;}
    });

    let reused=0, fetched=0, idx=0;
    const total=cards.length;
    const rebuilt=[];
    const isValidLoraImg=im=>!!(im&&typeof im==='object'&&!Array.isArray(im)&&typeof im.dataUrl==='string'&&im.dataUrl.length>0);
    const hasInlineLoraCardVisual=c=>{
      if(!c||typeof c!=='object')return false;
      if(typeof c.representativeImage==='string'&&c.representativeImage.length>0)return true;
      if(!Array.isArray(c.images))return false;
      return c.images.some(im=>!!(im&&typeof im==='object'&&!Array.isArray(im)&&[im.dataUrl,im.src,im.url,im.thumb].some(v=>typeof v==='string'&&v.length>0)));
    };
    for(const c of cards){
      idx++;
      const card=Object.assign({},c);
      const local=localMap[card.id];
      const hasIncomingRaw=card.rawMetadata&&typeof card.rawMetadata==='object'&&Object.keys(card.rawMetadata).length>0;
      if(!hasIncomingRaw){
        const localRaw=(local&&local.rawMetadata)||(card.fileName?localRawByFile[card.fileName+'|'+(card.fileSize||0)]:null);
        if(localRaw) card.rawMetadata=localRaw;
      }
      const hasInlineCardImgs=hasInlineLoraCardVisual(card);
      const sigHasImg=typeof card.imageSig==='string'&&card.imageSig.trim()!==''&&card.imageSig!=='v2:'&&card.imageSig!=='v1:';
      if(card.imagesStripped||(!hasInlineCardImgs&&(card.imageFileId||card.imageHadVisual===true||card.imageUploadError===true||
        (card.imageMeta!==undefined&&(!Array.isArray(card.imageMeta)||card.imageMeta.length>0))||sigHasImg))){
        if(card.imageMeta!==undefined&&!Array.isArray(card.imageMeta))throw new Error('이미지 메타 형식이 올바르지 않아 복원을 중단했어: '+(c&&c.title||card.id||'카드'));
        const expectedCount=Array.isArray(card.imageMeta)?card.imageMeta.length:null;
        const localValid=!!(local&&Array.isArray(local.images)&&local.images.every(isValidLoraImg)&&(expectedCount===null||local.images.length===expectedCount)&&(!card.imageFileId||local.images.length>0));
        if(!card.imageFileId){
          const explicitlyEmpty=expectedCount===0||card.imageSig==='v2:'||card.imageSig==='v1:';
          if((expectedCount!==null&&expectedCount>0)||sigHasImg||card.imageHadVisual===true||card.imageUploadError===true||!explicitlyEmpty)throw new Error('이미지 참조가 누락돼 있어 복원을 중단했어: '+(c&&c.title||card.id||'카드'));
          card.images=[];
        }else if(localValid && typeof card.imageSig==='string' && card.imageSig.startsWith('v2:') && local.sig===card.imageSig){
          // 로컬에 내용·개수까지 동일한 유효 이미지가 있음 → 다운로드 생략, 로컬 것 재사용
          card.images=local.images; reused++;
          setStatus(`불러오는 중 (${idx}/${total})\n로컬 재사용 ${reused} · 다운로드 ${fetched}\n${(c&&c.title||'제목 없음').slice(0,40)}`,'loading');
        }else{
          pending.push({item:card,local,expectedCount,localValid,sigHasImg});
          rebuilt.push(card);
          continue;
        }
        delete card.imageMeta; delete card.imagesStripped; delete card.imageSig; delete card.imageFileId; delete card.imageUploadError; delete card.imageStamp;
      }else if(!Array.isArray(card.images)){
        card.images=[];
      }
      rebuilt.push(card);
    }
    await restoreDriveImages(pending,'lora',async({item:card,local,expectedCount,localValid,sigHasImg},imgData)=>{
      try{
        if(!imgData||typeof imgData!=='object'||Array.isArray(imgData)||!Array.isArray(imgData.images)) throw new Error('이미지 파일 형식이 올바르지 않아');
        if(imgData.kind!=null&&imgData.kind!=='lora-lab-card-images')throw new Error('LoRA 이미지 파일 종류가 일치하지 않아');
        if(imgData.cardId!=null&&String(imgData.cardId)!==String(card.id)) throw new Error('다른 카드의 이미지 파일이 연결돼 있어');
        if(!imgData.images.every(isValidLoraImg))throw new Error('이미지 파일 안에 손상된 항목이 포함되어 있어');
        if(card.imageSig?.startsWith('v2:')){
          if(!imgData.images.length||(expectedCount!==null&&imgData.images.length!==expectedCount))throw new Error('이미지 개수가 일치하지 않아');
          if(loraCardImageSig(imgData)!==card.imageSig)throw new Error('이미지 내용 서명 검증에 실패했어');
          card.images=imgData.images; fetched++;
        }else if(loraLegacyMatches(card,imgData.images)){
          card.images=imgData.images; fetched++;
        }else if(localValid&&sigHasImg&&loraLegacyMatches(card,local.images)){
          // 구버전은 같은 파일을 덮어쓰기도 했다. ID와 길이는 내용 일치의 보증이 아니다.
          legacyCandidates.push(card.title||card.id);
          card.images=local.images; reused++;
        }else{
          throw new Error('구형 슬롯의 이미지 ID·길이·개수가 실제 파일과 달라. 다른 슬롯이나 JSON 백업을 확인해줘.');
        }
        delete card.imageMeta; delete card.imagesStripped; delete card.imageSig; delete card.imageFileId; delete card.imageUploadError; delete card.imageStamp;
      }catch(e){
        throw new Error('이미지 복원을 중단했어 (로컬 데이터는 아직 변경하지 않았어): '+(card.title||card.id||'카드')+' — '+(e.message||e));
      }
    },({item},i,n,resumed)=>setStatus('이미지 불러오는 중 ('+(i+1)+'/'+n+')\n로컬 재사용 '+reused+' · 이어받기 '+resumed+' · 다운로드 '+(i-resumed)+'\n'+String(item.title||'제목 없음').slice(0,40),'loading'));
    if(legacyCandidates.length){
      const names=legacyCandidates.slice(0,5).join(', ')+(legacyCandidates.length>5?' 외':'');
      if(!await driveConfirm('구형 Drive 이미지가 슬롯과 다른 카드 '+legacyCandidates.length+'개가 있어.\n'+names+
        '\n로컬 이미지의 ID와 길이는 일치하지만 원본과 같은 내용인지는 확인할 수 없어. 이 카드에는 로컬 이미지를 사용해 복원할까?'))
        throw new Error('복원을 취소했어. 로컬 데이터는 그대로야.');
    }
    if(state.cards!==startCardsRef||digestList(state.cards)!==startCardsSig||readLoraRevSafe()!==startRev)
      throw new Error('Drive 복원 도중 로컬 LoRA 데이터가 변경돼 덮어쓰기를 중단했어. 변경 내용을 확인한 뒤 다시 복원해줘.');
    const prevCards=state.cards;
    const prevSelectedId=state.selectedId;
    const prevSelectMode=state.selectMode;
    try{
      state.cards = dedupeLoraCardsForState(rebuilt);
      if(state.selected && typeof state.selected.clear==='function') state.selected.clear();
      state.selectedId=state.cards[0]?.id||null;
      if('selectMode' in state) state.selectMode=false;
      if(typeof saveCardsToIndexedDBNow==='function') await saveCardsToIndexedDBNow({force:true, expectedStartRev:startRev});
      else if(typeof save==='function'){const ok=await save(true);if(ok===false)throw new Error('로컬 저장에 실패했어.');}
      try{if(typeof window!=='undefined')window.loraDriveRestoreBusy=false;}catch(_){}
    }catch(saveErr){
      if(saveErr?.loraIdbCommitted){try{if(typeof render==='function')render();}catch(_){}throw saveErr;}
      state.cards=prevCards;
      state.selectedId=prevSelectedId;
      if('selectMode' in state) state.selectMode=prevSelectMode;
      try{ if(typeof render==='function') render(); }catch(_){}
      throw saveErr;
    }
    try{ if(typeof render==='function') render(); }catch(renderErr){
      console.error('LoRA Drive 복원 후 렌더 오류:',renderErr);
      setStatus('Drive 복원 저장은 완료했지만 화면 갱신에 실패했어. 새로고침해줘: '+(renderErr.message||renderErr),'err');
      return;
    }
    if(reused||fetched) safeToast(`☁️ 복원: 로컬 재사용 ${reused} · 새로 받음 ${fetched}`);
    }finally{
      try{if(typeof window!=='undefined')window.loraDriveRestoreBusy=false;}catch(_){}
    }
  }
  // ===== /LoRA Lab 전용 =====

  // ===== Result Gallery 전용: 이미지 분리 저장 (LoRA Lab v2 이식) =====
  // 메인 파일엔 항목 메타 + 이미지 참조(imageFileId)만 담고,
  // 대표 thumb + 보조 subs의 dataUrl은 항목별 파일로 쪼개 저장해 V8 문자열 한계(~512MB)를 회피한다.
  // 기존 단일 백업 파일(appFileName)은 절대 건드리지 않아 롤백이 항상 가능하다(비파괴).
  function rgMainFileName(){
    const base=(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME) ? GIST_FILE_NAME.replace(/\.json$/,'') : 'result_gallery_data';
    return base+'_drive_v2.json';
  }
  function rgImgFileName(itemId){
    return 'rg_img_'+String(itemId||'').replace(/[^a-zA-Z0-9_-]/g,'')+'.json';
  }
  // 이미지 세트 변경 감지용 시그니처(재업로드 스킵 판단). 대표 thumb 길이 + 보조별 id:길이.
  function rgItemImageSig(it){
    const subs=Array.isArray(it&&it.subs)?it.subs:[];
    const mainLen=(it&&typeof it.thumb==='string')?it.thumb.length:0;
    return 'm:'+mainLen+'|'+subs.map(s=>((s&&s.id)||'')+':'+((s&&typeof s.thumb==='string')?s.thumb.length:0)).join('|');
  }
  async function rgLegacyItemImageSig(it){
    const data=async x=>x&&typeof x.thumb==='string'&&x.thumb?x.thumb:
      x&&(x.key||(typeof rgImgKey==='function'&&rgImgKey(x)))?await rgImgData(x):'';
    const mainData=await data(it),parts=[];
    for(const s of Array.isArray(it&&it.subs)?it.subs:[]){
      const d=await data(s);
      parts.push(((s&&s.id)||'')+':'+d.length);
    }
    return 'm:'+mainData.length+'|'+parts.join('|');
  }
  // 항목에서 이미지(dataUrl)를 뺀 메타 사본을 만든다. 보조는 껍데기(썸네일 제외)로 유지해
  // 이미지 파일이 유실돼도 파일명·크기·해시 등 재매칭 단서는 살아남는다.
  function rgStripItem(it){
    const meta={};
    for(const k in it){
      if(k==='thumb'||k==='subs') continue;
      meta[k]=it[k];
    }
    meta.subs=(Array.isArray(it.subs)?it.subs:[]).map(s=>{
      const sub={};
      for(const k in s){ if(k==='thumb') continue; sub[k]=s[k]; }
      return sub;
    });
    return meta;
  }

  // ── 썸네일 저장소 연동 (Result Gallery 4단계) ──
  // 카드에 썸네일 글자가 없어도 갤러리의 썸네일 저장소 주소(thumbKey)가 있으면 '이미지 있음'으로 본다.
  // 주소 = 썸네일 글자의 SHA-256 이므로, 서명 계산에서는 주소를 해시 그대로 쓴다(서명 값이 바뀌지 않음).
  function rgDeclaredThumbKey(img){const raw=img&&!rgIsDataUrl(img.thumb)&&typeof img.thumbKey==='string'?img.thumbKey.trim():'';return raw?(rgNormHex64(raw)||raw):'';}
  function rgNormSubId(id){
    if(typeof id==='string')return id.trim()?id:'';
    if(typeof id==='number'&&Number.isFinite(id))return String(id);
    return '';
  }
  function rgNormCardId(id){
    if(typeof id==='string')return id.trim()?id:'';
    if(typeof id==='number'&&Number.isFinite(id))return String(id);
    return '';
  }
  function rgNormHex64(v){return typeof v==='string'&&/^[a-fA-F0-9]{64}$/.test(v)?v.toLowerCase():'';}
  function rgHasRawHash(v){return v!=null&&v!==''&&!(typeof v==='string'&&!v.trim());}
  function rgIsDataUrl(v){if(typeof v!=='string')return false;let i=v.indexOf(','),n=0,p=0;if(i<13||!/^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[a-z0-9.+-]+=[^;,]+)*;base64$/i.test(v.slice(0,i)))return false;while(++i<v.length){const c=v.charCodeAt(i);if(c===32||c===9||c===10||c===13)continue;n++;if(c===61){if(++p>2)return false}else if(p||!(c>=65&&c<=90||c>=97&&c<=122||c>=48&&c<=57||c===43||c===47))return false}return n>=4&&n%4===0}
  function rgHasInvalidInline(img){return !!(img&&img.thumb!=null&&img.thumb!==''&&!rgIsDataUrl(img.thumb));}
  function rgHasImageConflict(img){
    if(!img||typeof img!=='object')return false;
    if(rgHasInvalidInline(img)||img.rgHashConflict||(img.thumbStripped!==undefined&&typeof img.thumbStripped!=='boolean'))return true;
    const tk=rgNormHex64(img.thumbKey),rh=rgNormHex64(img.rgThumbHash);
    if((rgHasRawHash(img.thumbKey)&&!tk)||(rgHasRawHash(img.rgThumbHash)&&!rh))return true;
    return !!(tk&&rh&&tk!==rh);
  }
  async function rgAssertOneExpectedHash(obj,val,label){
    const exp=[...new Set([obj?.thumbKey,obj?.rgThumbHash].map(rgNormHex64).filter(Boolean))];
    if(exp.length>1)throw new Error(label+'의 이미지 검증 해시(thumbKey/rgThumbHash)가 서로 일치하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
    if(exp.length!==1)return;
    if(typeof val==='string'&&val){
      const actual=rgNormHex64(await rgSha256(val));
      if(actual!==exp[0])throw new Error(label+'가 카드의 기존 이미지 해시(thumbKey/rgThumbHash)와 일치하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
      return;
    }
    if(val&&val.k){
      if(rgNormHex64(val.k)!==exp[0])throw new Error(label+'의 저장소 해시가 카드의 기존 이미지 해시와 일치하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
      return;
    }
    throw new Error(label+'의 기대 이미지 해시(thumbKey/rgThumbHash)가 선언돼 있지만 실제 이미지 데이터가 누락돼 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
  }
  async function rgAssertCardExpectedHashes(targetItem,mainVal,subMap,preserveInline,fallbackSubKeys){
    await rgAssertOneExpectedHash(targetItem,mainVal,'대표 이미지');
    const subs=Array.isArray(targetItem?.subs)?targetItem.subs:[];
    for(let si=0;si<subs.length;si++){
      const s=subs[si];if(!s)continue;
      const sid=rgNormSubId(s.id),mapped=sid&&subMap?subMap[sid]:'';
      const inlineSub=preserveInline&&typeof s.thumb==='string'&&s.thumb?s.thumb:'';
      const fallbackKey=Array.isArray(fallbackSubKeys)&&fallbackSubKeys[si]||'';
      await rgAssertOneExpectedHash(s,inlineSub||mapped||fallbackKey,'보조 이미지');
    }
  }
  function rgImgKey(img){
    const normHash=typeof rgNormHex64==='function'?rgNormHex64:v=>typeof v==='string'&&/^[a-f0-9]{64}$/i.test(v)?v.toLowerCase():'';
    const hasRaw=v=>v!=null&&v!==''&&!(typeof v==='string'&&!v.trim());
    const conflict=typeof rgHasImageConflict==='function'?rgHasImageConflict:img=>{if(!img)return false;const tk=normHash(img.thumbKey),rh=normHash(img.rgThumbHash);return !!(img.rgHashConflict||(hasRaw(img.thumbKey)&&!tk)||(hasRaw(img.rgThumbHash)&&!rh)||(tk&&rh&&tk!==rh)||(img.thumbStripped!==undefined&&typeof img.thumbStripped!=='boolean'))};
    return img&&(img.thumb==null||img.thumb==='')&&!conflict(img)&&typeof rgHasThumb==='function'&&rgHasThumb(img)?normHash(img.thumbKey):'';
  }
  function rgImgPresent(img){return !!(img&&(img.thumb!=null&&img.thumb!==''?rgIsDataUrl(img.thumb):rgImgKey(img)));}
  // 업로드·비교 순간에만 썸네일 글자를 얻는다: 카드에 있으면 그대로, 없으면 저장소에서 읽고 SHA-256 해시 일치까지 확인
  async function rgImgData(x){
    const isData=typeof rgIsDataUrl==='function'?rgIsDataUrl:v=>{if(typeof v!=='string')return false;const i=v.indexOf(','),b=v.slice(i+1).replace(/[\t\n\r ]+/g,'');return i>=13&&/^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[a-z0-9.+-]+=[^;,]+)*;base64$/i.test(v.slice(0,i))&&b.length>=4&&b.length%4===0&&/^[a-z0-9+/]+={0,2}$/i.test(b)};
    if(x&&x.thumb!=null&&x.thumb!=='')return isData(x.thumb)?x.thumb:'';
    const normHash=typeof rgNormHex64==='function'?rgNormHex64:v=>typeof v==='string'&&/^[a-f0-9]{64}$/i.test(v)?v.toLowerCase():'';
    const hasRaw=v=>v!=null&&v!==''&&!(typeof v==='string'&&!v.trim());
    const conflict=typeof rgHasImageConflict==='function'?rgHasImageConflict:img=>{if(!img)return false;const tk=normHash(img.thumbKey),rh=normHash(img.rgThumbHash);return !!(img.rgHashConflict||(hasRaw(img.thumbKey)&&!tk)||(hasRaw(img.rgThumbHash)&&!rh)||(tk&&rh&&tk!==rh)||(img.thumbStripped!==undefined&&typeof img.thumbStripped!=='boolean'))};
    if(!x||conflict(x))return '';
    const k=normHash(x.key||(typeof rgImgKey==='function'?rgImgKey(x):typeof rgHasThumb==='function'&&rgHasThumb(x)?x.thumbKey:''));
    if(k&&typeof rgThumbData==='function'){
      const d=await rgThumbData(k);
      if(!isData(d)||normHash(await rgSha256(d))!==k)return '';
      return d;
    }
    return '';
  }
  // SHA-256은 이미지별로 계산해 카드 전체 base64를 한 문자열로 합치지 않는다.
  async function rgSha256(text){
    if(!globalThis.crypto?.subtle)throw new Error('이 환경에서는 안전한 이미지 비교를 사용할 수 없어. 저장을 중단했어.');
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
  }
  async function rgImageHash(x,digest=rgSha256){ // 썸네일 글자가 있으면 그 SHA-256, 없으면 주소(=같은 값), 둘 다 없으면 빈 문자열의 SHA-256
    if(x&&x.thumb)return await digest(x.thumb);
    const k=x&&(x.key||rgImgKey(x));
    return rgNormHex64(k)||k||await rgSha256('');
  }
  async function rgStrongImageSig(it,digest=rgSha256){
    const hashes=[];
    for(const sub of (Array.isArray(it.subs)?it.subs:[])){
      if(sub&&(sub.thumb||sub.key||rgImgKey(sub)))hashes.push([sub.id||'',await rgImageHash(sub,digest)]);
    }
    return 'sha256:'+await rgSha256(JSON.stringify([await rgImageHash(it,digest),hashes]));
  }
  function rgDriveFileStamp(file){
    return file?.version&&file?.md5Checksum&&file?.size!=null
      ?JSON.stringify([String(file.version),file.md5Checksum,String(file.size)]):'';
  }
  async function rgSameImageContents(a,b){ // a: 로컬(글자 또는 주소), b: Drive 파일(글자)
    if(!b||typeof b!=='object'||Array.isArray(b)||(Object.getPrototypeOf(b)!==null&&Object.getPrototypeOf(Object.getPrototypeOf(b))!==null))return false;
    const isData=typeof rgIsDataUrl==='function'?rgIsDataUrl:v=>{if(typeof v!=='string')return false;const i=v.indexOf(','),b=v.slice(i+1).replace(/[\t\n\r ]+/g,'');return i>=13&&/^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[a-z0-9.+-]+=[^;,]+)*;base64$/i.test(v.slice(0,i))&&b.length>=4&&b.length%4===0&&/^[a-z0-9+/]+={0,2}$/i.test(b)};
    if('thumb' in b&&b.thumb!==undefined&&b.thumb!==''&&!isData(b.thumb))return false;
    if((await rgImgData(a))!==(b.thumb||''))return false;
    if(b.subs!==undefined&&(!Array.isArray(b.subs)||!Array.from(b.subs).every(s=>s&&typeof s==='object'&&!Array.isArray(s)&&(!('id' in s)||s.id==null||typeof s.id==='string'||Number.isFinite(s.id))&&(!('thumb' in s)||s.thumb===undefined||s.thumb===''||isData(s.thumb)))))return false;
    const seen=new Set(),sid=typeof rgNormSubId==='function'?rgNormSubId:id=>typeof id==='string'?(id.trim()?id:''):Number.isFinite(id)?String(id):'';
    const left=(a.subs||[]).filter(s=>s&&(s.thumb||s.key)),right=(b.subs||[]).filter(s=>s&&s.thumb);
    if(left.length!==right.length)return false;
    for(let i=0;i<left.length;i++){
      const id=sid(right[i].id);
      if(!id||seen.has(id)||sid(left[i].id)!==id)return false;
      seen.add(id);
      if((await rgImgData(left[i]))!==right[i].thumb)return false;
    }
    return true;
  }
  async function rgReadFileStamp(id,fresh=false,signal){
    const params=new URLSearchParams({fields:'id,version,md5Checksum,size'});
    const file=await (await driveFetch(DRIVE_API+'/'+encodeURIComponent(id)+'?'+params.toString(),fresh?{cache:'no-store',signal}:undefined)).json();
    return file.id===id?rgDriveFileStamp(file):'';
  }
  // 재개 기록은 갤러리/썸네일 DB와 독립적이다. 구형 키 전체를 유지해 v2 파일별 범위와 v3 범위를 구분한다.
  async function rgCheckpointStore(){
    const root='rg_drive_resume_v1:',v3Prefix=root+'v3:'+rgV3IndexName()+':';
    const storeName='checkpoints',rows=new Map(),legacy=new Map();
    let prefix;
    const db=await new Promise((resolve,reject)=>{
      let blocked=false;
      const req=indexedDB.open('resultGallery.driveResume.db',1);
      req.onupgradeneeded=()=>{
        if(blocked){req.transaction.abort();return;}
        req.result.createObjectStore(storeName,{keyPath:'key'});
      };
      req.onblocked=()=>{blocked=true;reject(new Error('재개 정보 DB가 다른 창에서 사용 중이야. 다른 창을 닫고 다시 시도해줘.'));};
      req.onerror=()=>reject(req.error);
      req.onsuccess=()=>{
        const conn=req.result;
        if(blocked){conn.close();return;}
        conn.onversionchange=()=>conn.close();
        resolve(conn);
      };
    });
    // 요청 성공만으로는 커밋이 보장되지 않는다. 이전 저장소에서 옮길 때만 strict를 사용한다.
    function write(run,moving=false){
      return new Promise((resolve,reject)=>{
        const tx=db.transaction(storeName,'readwrite',moving?{durability:'strict'}:undefined);
        let failure;
        tx.oncomplete=()=>resolve();
        tx.onabort=()=>reject(failure||tx.error||new Error('재개 정보 기록 취소'));
        const guard=fn=>()=>{try{fn();}catch(e){failure=e;tx.abort();}};
        guard(()=>run(tx.objectStore(storeName),guard))();
      });
    }
    function parse(raw){
      if(!raw)return null;
      try{
        const d=JSON.parse(raw);
        if(d&&typeof d.id==='string'&&d.id&&typeof d.sig==='string'&&d.sig&&typeof d.stamp==='string'&&d.stamp)return d;
      }catch(_){}
      return null;
    }
    try{
      // 구버전에서 용량을 거의 다 쓴 경우에도 로컬 카드 저장 전에 공간을 돌려준다.
      for(let i=0,n=localStorage.length;i<n;i++){
        const key=localStorage.key(i);
        if(!key?.startsWith(root))continue;
        const suffix=key.slice(root.length);
        if(suffix.startsWith('v3:')?!key.startsWith(v3Prefix):!/^[-\w]+:./s.test(suffix))continue;
        const raw=localStorage.getItem(key);
        if(parse(raw))legacy.set(key,raw);
      }
      await write((store,guard)=>{
        const req=store.getAll();
        req.onsuccess=guard(()=>{
          for(const {key,raw} of req.result)rows.set(key,raw);
          for(const [key,raw] of legacy){
            if(rows.has(key))continue;
            store.add({key,raw});
            rows.set(key,raw);
          }
        });
      },legacy.size>0);
      // DB 커밋 도중 다른 탭에서 바뀐 값이나 기존 DB와 다른 값은 그대로 둔다.
      let moved=0;
      for(const [key,raw] of legacy){
        if(rows.get(key)!==raw)continue;
        if(localStorage.getItem(key)===raw)localStorage.removeItem(key);
        legacy.delete(key);
        if(++moved%512===0)await new Promise(resolve=>setTimeout(resolve,0));
      }
    }catch(e){db.close();throw new Error('재개 정보를 준비하지 못했어. 기존 데이터는 지우지 말고 다시 시도해줘: '+e.message);}
    return {
      persistent:true,
      select(v2Id){prefix=v2Id?root+v2Id+':':v3Prefix;},
      get(cardId,existing){
        const key=prefix+cardId,d=parse(rows.get(key));
        if(!legacy.has(key))return d;
        // 드물게 두 저장소에 다른 값이 남은 경우 현재 Drive 스탬프와 일치하는 쪽을 우선한다.
        if(d&&existing.stamps?.get(d.id)===d.stamp)return d;
        return parse(legacy.get(key))||d;
      },
      async put(cardId,entry){
        const key=prefix+cardId,raw=JSON.stringify(entry);
        try{await write(store=>store.put({key,raw}));}
        catch(e){throw new Error('비교 재개 정보를 기록하지 못했어. 기존 데이터는 지우지 말고 다시 시도해줘: '+e.message);}
        rows.set(key,raw);
      },
      async finish(items){
        if(!rows.size&&!legacy.size)return;
        const saved=new Map(items.map(m=>[String(m.id),m]));
        function covered(key,raw){
          if(key.startsWith(prefix))return saved.has(key.slice(prefix.length));
          // 이전 앱에서 첫 v3 저장을 마치면 v2 파일 ID로 된 재개 기록이 남을 수 있다.
          // 다른 범위는 검증된 카드와 실제 Drive 파일·서명·스탬프가 전부 일치할 때만 정리한다.
          if(prefix!==v3Prefix||!key.startsWith(root))return false;
          const match=/^[-\w]+:(.+)$/s.exec(key.slice(root.length));
          const m=match&&saved.get(match[1]),d=m&&parse(raw);
          return !!(d&&d.itemId===m.id&&d.id===m.imageFileId&&d.sig===m.imageSig&&d.stamp===m.imageStamp);
        }
        // 읽기와 삭제를 같은 트랜잭션에 묶어 도중에 새로 기록된 다른 작업의 값은 보존한다.
        await write((store,guard)=>{
          const req=store.getAll();
          req.onsuccess=guard(()=>{
            // getAll()의 기본 키 순서에서 연속으로 확인된 구간만 한 번에 삭제한다.
            let first=null,last=null;
            function flush(){
              if(first!==null)store.delete(first===last?first:IDBKeyRange.bound(first,last));
              first=null;
            }
            for(const {key,raw} of req.result){
              if(!rows.has(key)||rows.get(key)!==raw||!covered(key,raw)){flush();continue;}
              if(first===null)first=key;
              last=key;
            }
            flush();
          });
        });
        for(const [key,raw] of legacy){
          if(covered(key,raw)&&localStorage.getItem(key)===raw)localStorage.removeItem(key);
        }
      },
      close(){db.close();}
    };
  }

  function rgRememberImageFile(ids,file){
    if(!file?.id)return;
    ids.add(file.id);
    if(typeof file.name==='string'&&file.name)ids.names.set(file.id,file.name);
    const stamp=rgDriveFileStamp(file);
    if(stamp)ids.stamps.set(file.id,stamp);
    if(ids.sha256&&file.sha256Checksum)ids.sha256.set(file.id,rgNormHex64(file.sha256Checksum));
  }
  async function rgExistingImageIds(forSave=false){
    const ids=new Set();ids.stamps=new Map();ids.names=new Map();let pageToken='';
    if(forSave)ids.sha256=new Map();
    do{
      const params=new URLSearchParams({spaces:'appDataFolder',fields:'nextPageToken,incompleteSearch,files(id,name,version,md5Checksum,size'+(forSave?',sha256Checksum':'')+')',
        q:"name contains 'rg_img_' and 'appDataFolder' in parents and trashed=false",pageSize:'1000'});
      if(pageToken)params.set('pageToken',pageToken);
      const readPage=async()=>await (await driveFetch(DRIVE_API+'?'+params.toString(),forSave?{cache:'no-store'}:undefined)).json();
      const data=forSave?await rgNetRetry('Drive 이미지 목록 페이지',readPage):await readPage();
      if(data.incompleteSearch)throw new Error('Drive 이미지 파일 목록이 불완전해 작업을 중단했어.');
      (data.files||[]).forEach(file=>rgRememberImageFile(ids,file));pageToken=data.nextPageToken||'';
    }while(pageToken);
    return ids;
  }

  // 버전이 증가해도 같은 파일의 크기와 MD5가 유지된 경우에만 추가 내용 검증을 시도한다.
  function rgImageVersionAdvanced(before,after){
    try{
      const a=JSON.parse(before),b=JSON.parse(after);
      return Array.isArray(a)&&Array.isArray(b)&&a.length===3&&b.length===3&&
        /^\d+$/.test(a[0])&&/^\d+$/.test(b[0])&&BigInt(b[0])>BigInt(a[0])&&
        /^[a-f0-9]{32}$/i.test(a[1])&&a[1]===b[1]&&/^\d+$/.test(a[2])&&a[2]===b[2];
    }catch(_){return false;}
  }

  async function rgGetImageMeta(id){
    const fields='id,name,version,md5Checksum,size,sha256Checksum,trashed,spaces';
    const url=DRIVE_API+'/'+encodeURIComponent(id)+'?'+new URLSearchParams({fields});
    const file=await (await driveFetch(url,{cache:'no-store'})).json();
    if(file?.id!==id)throw new Error('Drive 이미지 파일 ID를 확인할 수 없어 저장을 중단했어.');
    if(file.trashed===true)return null;
    if(file.trashed!==false||!file.spaces?.includes('appDataFolder')||!file.name?.startsWith('rg_img_')||!rgDriveFileStamp(file))
      throw new Error('Drive 이미지 파일 정보를 확인할 수 없어 저장을 중단했어.');
    return file;
  }

  async function rgFindMissingImage(id,ids){
    try{
      const file=await rgNetRetry('목록에서 빠진 이미지 확인',()=>rgGetImageMeta(id));
      if(!file)return false;
      rgRememberImageFile(ids,file);
      return true;
    }catch(e){if(e.status===404)return false;throw e;}
  }

  // 요청 한도 대기는 갤러리 저장 중에만 적용하고, 쓰기는 기존 재검증 경로를 거쳐 재시도한다.
  const RG_NET_RETRY_DELAYS=[2000,5000,10000];
  const RG_LIMIT_DELAYS=[2000,4000,8000,16000,32000];
  async function rgWaitForLimit(stats){
    while(stats&&stats===rgNetStats&&stats.pauseUntil>Date.now()){
      await new Promise(resolve=>setTimeout(resolve,stats.pauseUntil-Date.now()));
    }
  }
  function rgRateLimited(e){
    return e?.status===429||(e?.status===403&&
      (e.reason?/^(userRateLimitExceeded|rateLimitExceeded)$/.test(e.reason):/^(user )?rate limit exceeded\.?$/i.test(String(e.message||'').trim())));
  }
  let rgNetStats=null; // 저장 1회 동안의 재시도 기록 {retries,lastRetry,lastFailed}
  function rgIsNetError(e){
    return !!e&&e instanceof TypeError&&/failed to fetch|fetch failed|terminated|aborted|socket|econn|etimedout|enotfound|network ?error|networkerror|load failed|err_|body stream|stream/i.test(String(e.message||''));
  }
  // 일시적 서버/인증/네트워크 오류는 '슬롯 손상(broken)'으로 오판하지 않도록 별도 분류한다.
  function rgIsTransientOrAuthError(e){
    if(rgIsNetError(e))return true;
    if(e&&e.name==='AbortError')return true;
    if(e instanceof TypeError&&!/cannot read|is not a function|is not iterable|undefined|null/i.test(String(e.message||'')))return true;
    const st=Number(e&&e.status);
    if(st===401||st===403||st===408||st===429||(st>=500&&st<600))return true;
    const msg=String((e&&e.message)||'');
    if(/인증이 만료|rate limit|quota|too many requests|service unavailable|internal error|backend error|50[0-4]|429|401|403/i.test(msg))return true;
    return false;
  }
  async function rgNetRetry(label,fn){
    const stats=rgNetStats;
    for(let attempt=0;;attempt++){
      if(stats?.pauseUntil)await rgWaitForLimit(stats);
      try{return await fn(attempt);}
      catch(e){
        if(stats&&stats===rgNetStats&&rgRateLimited(e)){
          if(e.rgExhausted||attempt>=RG_LIMIT_DELAYS.length||e.retryAfterMs>120000){
            stats.lastFailed=label;e.rgExhausted=true;throw e;
          }
          const wait=Math.max(e.retryAfterMs||0,RG_LIMIT_DELAYS[attempt]+Math.floor(Math.random()*1000));
          stats.pauseUntil=Math.max(stats.pauseUntil||0,Date.now()+wait);
          stats.retries++;stats.limits++;stats.lastRetry=label;
          setStatus('Drive 요청 한도에 도달했어. '+Math.ceil(wait/1000)+'초 뒤 다시 시도할게. ('+label+')','loading');
          continue;
        }
        if(!rgIsNetError(e))throw e;
        if(attempt>=RG_NET_RETRY_DELAYS.length){if(rgNetStats)rgNetStats.lastFailed=label;throw e;}
        if(rgNetStats){rgNetStats.retries++;rgNetStats.lastRetry=label;}
        const wait=RG_NET_RETRY_DELAYS[attempt];
        try{setStatus('네트워크가 잠시 끊겨 다시 시도하는 중… ('+label+' · '+(attempt+1)+'/'+RG_NET_RETRY_DELAYS.length+', '+(wait/1000)+'초 뒤)','loading');}catch(_){}
        await new Promise(resolve=>setTimeout(resolve,wait));
      }
    }
  }
  // 새 파일 만들기(POST) 재시도 전용: 첫 요청이 실제로는 성공했을 수 있으니, 다시 보내기 전에 같은 이름의 파일을 먼저 찾는다.
  // 찾으면 업로드 응답과 같은 항목(id,name,version,md5Checksum,size)으로 돌려준다.
  async function rgFindCreatedFile(name){
    const f=await findDriveFileByName(name);
    if(!f?.id)return null;
    const params=new URLSearchParams({fields:'id,name,modifiedTime,version,md5Checksum,size'});
    const meta=await (await driveFetch(DRIVE_API+'/'+encodeURIComponent(f.id)+'?'+params.toString())).json();
    return meta&&meta.id===f.id?meta:null;
  }
  async function rgFindCreatedFiles(name){
    if(typeof listDriveFilesByName==='function')return await listDriveFilesByName(name);
    const one=await findDriveFileByName(name);
    return one?.id?[one]:[];
  }
  async function rgNetRetryCreate(label,name,create,existing,verify){
    return await rgNetRetry(label,async attempt=>{
      if(attempt>0){
        const multi=typeof rgFindCreatedFiles==='function';
        const cands=multi?await rgFindCreatedFiles(name):
          typeof rgFindCreatedFile==='function'?[await rgFindCreatedFile(name)]:[];
        for(const cand of cands){
          if(!cand?.id||existing?.has(cand.id))continue;
          const meta=await rgGetImageMeta(cand.id);
          if(!meta||meta.name!==name)continue;
          if(typeof verify==='function'&&!(await verify(meta)))continue;
          return meta;
        }
      }
      return await create();
    });
  }
  // 메인·슬롯·색인 쓰기: 재시도(attempt>0) 전 beforeRetry로 타 기기 동시 변경 여부를 재확인한다.
  async function rgWriteMainBlobRetry(label,fileId,blob,name,beforeRetry){
    if(fileId){
      return await rgNetRetry(label,async attempt=>{
        if(attempt>0&&typeof beforeRetry==='function'){
          const alreadyDone=await beforeRetry();
          if(alreadyDone)return alreadyDone;
        }
        return await rgWriteMainBlob(fileId,blob,name);
      });
    }
    return await rgNetRetry(label,async attempt=>{
      if(attempt>0&&typeof beforeRetry==='function'){
        const alreadyDone=await beforeRetry();
        if(alreadyDone)return alreadyDone;
      }else if(attempt>0){
        const found=await rgFindCreatedFile(name);
        if(found)return found;
      }
      return await rgWriteMainBlob(null,blob,name);
    });
  }

  // Read-only preflight: inspect presence/flags, never hash, restore, or remove images.
  function rgRecordSaveStage(phase,done,total){
    try{if(typeof localStorage!=='undefined')localStorage.setItem('rg_drive_last_stage_v1',JSON.stringify({phase,done,total,at:new Date().toISOString()}));}catch(_){}
  }
  // ── Result Gallery Drive 저장 실패 이력 ──
  // 실패하면 상세를 쌓고, Drive 저장이 성공하면 상세를 지우고 요약 1줄(최근 5개)만 남긴다. Gist 이력과는 서로 건드리지 않는다.
  const RG_DRIVE_HIST_KEY='rg_drive_fail_history_v1',RG_DRIVE_SUM_KEY='rg_drive_fail_summary_v1',RG_MAIN_READ_DIAG_KEY='rg_drive_main_read_fail_v1';
  function rgLsGet(key,fallback){try{if(typeof localStorage==='undefined')return fallback;const v=JSON.parse(localStorage.getItem(key)||'null');return v==null?fallback:v;}catch(_){return fallback;}}
  function rgLsSet(key,value){try{if(typeof localStorage!=='undefined')localStorage.setItem(key,JSON.stringify(value));}catch(_){}}
  function rgLsDel(key){try{if(typeof localStorage!=='undefined')localStorage.removeItem(key);}catch(_){}}
  function rgTakeMainReadDiag(){const d=rgLsGet(RG_MAIN_READ_DIAG_KEY,null);if(d)rgLsDel(RG_MAIN_READ_DIAG_KEY);return d;}
  function rgDriveHistoryGet(){
    const list=rgLsGet(RG_DRIVE_HIST_KEY,[]);
    const arr=Array.isArray(list)?list:[];
    // 이전 버전에서 따로 남긴 메인 읽기 진단 기록은 이력 한 건으로 옮긴다.
    const leftover=rgTakeMainReadDiag();
    if(leftover){arr.push({at:leftover.at||'',stage:'(이전 기록)',error:leftover.error||'',mainRead:leftover});rgLsSet(RG_DRIVE_HIST_KEY,arr.slice(-20));}
    return arr.slice(-20);
  }
  function rgDriveHistoryAdd(entry){const list=rgDriveHistoryGet();list.push(entry);rgLsSet(RG_DRIVE_HIST_KEY,list.slice(-20));}
  function rgDriveHistoryResolve(){
    const list=rgDriveHistoryGet();
    if(list.length){
      const last=list[list.length-1];
      const sums=rgLsGet(RG_DRIVE_SUM_KEY,[]);
      const arr=Array.isArray(sums)?sums:[];
      arr.push({from:list[0].at||'',to:last.at||'',count:list.length,lastStage:last.stage||'',lastError:last.error||'',resolvedAt:new Date().toISOString()});
      rgLsSet(RG_DRIVE_SUM_KEY,arr.slice(-5));
    }
    rgLsDel(RG_DRIVE_HIST_KEY);rgLsDel(RG_MAIN_READ_DIAG_KEY);
  }
  function rgDriveHistoryLines(){
    const lines=['Drive 저장 실패 이력 (Drive 저장이 성공하면 요약 1줄로 정리됩니다)'];
    const latest=rgLsGet('rg_drive_image_check_v1',null);
    if(latest?.counts){
      const c=latest.counts;
      lines.push('마지막 이미지 확인 ('+latest.at+') · '+latest.result,
        '  버전만 변경 후 재사용 '+c.versionReuse+' · 본문 대조 '+c.bodyChecks+' · 목록 재조회 '+c.relisted+' · 개별 조회 '+c.lookups+' · 개별 조회로 발견 '+c.found+' · 조회 상한 이후 목록 기준 처리 '+(c.listOnly||0)+' · 요청 한도 재시도 '+c.limits,
        '  새 파일 사유 · 이전 연결 없음 '+c.unlinked+' · 이미지 변경 '+c.changed+' · 기존 파일 없음 '+c.missing+' · 파일 정보 불일치 '+c.stamp+' · 내용 불일치 '+c.content+' · 소유권/형식 등 '+c.other);
    }
    const list=rgDriveHistoryGet();
    if(!list.length)lines.push('  현재 해결되지 않은 Drive 저장 실패 없음');
    for(const e of list){
      lines.push('  - '+(e.at||'?')+' · 단계: '+(e.stage||'?')+' · 오류: '+(e.error||'?')+(e.failedRequest?' · 실패한 요청: '+e.failedRequest:'')+(e.netRetries?' · 네트워크 재시도 '+e.netRetries+'회':''));
      const f=e.mainRead;
      if(f){
        lines.push('    메인 읽기 · 파일 ID: '+(f.fileId||'?')+' · Drive 표시 크기: '+(f.driveSize??'?')+' bytes · 다시 받은 크기: '+(f.receivedBytes??'?')+' bytes'+(f.rereadError?' · 재조회 실패: '+f.rereadError:'')+(f.metaError?' · 정보 조회 실패: '+f.metaError:''),
          '    수정 시각: '+(f.modifiedTime||'?')+' · 버전: '+(f.version||'?'),
          '    앞부분: '+JSON.stringify(f.head??''),'    끝부분: '+JSON.stringify(f.tail??''));
      }
    }
    const sums=rgLsGet(RG_DRIVE_SUM_KEY,[]);
    if(Array.isArray(sums)&&sums.length){
      lines.push('Drive 해결된 실패 요약 (최근 5개)');
      for(const s of sums)lines.push('  - '+s.from+' ~ '+s.to+' 실패 '+s.count+'회 → '+s.resolvedAt+' 저장 성공 · 마지막 단계: '+s.lastStage+' · 마지막 오류: '+s.lastError);
    }
    lines.push('');
    return lines;
  }

  // ── Result Gallery 전용 스트리밍 판독기 ──
  // 메인 백업을 문자열 하나로 만들지 않고 바이트를 흘려 읽는다. 괄호·따옴표만 추적해
  // 루트 정보, 슬롯 정보(items 제외), 카드(선택)를 한 건씩 잘라 해석한다. 한 번에 메모리에 올라가는 건 카드 1장 분량.
  async function rgStreamMainSlots(fileId,opt={}){
    const res=await driveFetch(`${DRIVE_API}/${fileId}?alt=media`);
    if(!res.body||typeof res.body.getReader!=='function')throw new Error('이 환경에서는 Drive 백업을 나눠 읽을 수 없어.');
    const reader=res.body.getReader();
    const dec=new TextDecoder('utf-8',{ignoreBOM:true,fatal:true});
    const parseNoDupJson=text=>{
      const val=JSON.parse(text);
      const st=[];
      let i=0,n=text.length;
      while(i<n){
        const c=text.charCodeAt(i);
        if(c===32||c===9||c===10||c===13){i++;continue;}
        if(c===34){
          const s=i++;
          // JSON.parse가 문법을 검증한 뒤 문자열 끝까지만 한 번 순회한다.
          while(i<n){const ch=text.charCodeAt(i);if(ch===34)break;i+=ch===92?2:1;}
          const top=st[st.length-1];
          if(top&&top.t===1&&top.k){
            const key=JSON.parse(text.slice(s,i+1));
            if(key.indexOf('\uFEFF')!==-1||top.seen.has(key))throw bad();
            top.seen.add(key);
          }
          i++;continue;
        }
        if(c===123)st.push({t:1,k:true,seen:new Set()});
        else if(c===91)st.push({t:0});
        else if(c===125||c===93)st.pop();
        else if(c===58){const top=st[st.length-1];if(top&&top.t===1)top.k=false;}
        else if(c===44){const top=st[st.length-1];if(top&&top.t===1)top.k=true;}
        i++;
      }
      return val;
    };
    const KEY_MAX=4096;
    const Q=34,BS=92,LB=123,RB=125,LS=91,RS=93,CO=58,CM=44;
    const stack=[],slots=[];
    let inStr=false,esc=false,keyBuf=null,read=0,header=null,slotIndex=-1,itemIndex=0,lastProg=0,rootClosed=false;
    let bomIdx=0;
    let rootRec=null,slotRec=null,itemRec=null;
    const newRec=()=>({parts:[],start:-1,on:false});
    const recOn=(r,i)=>{r.on=true;r.start=i;};
    const recOff=(r,chunk,i)=>{r.parts.push(chunk.slice(r.start,i+1));r.on=false;r.start=-1;};
    const recText=r=>{let n=0;for(const p of r.parts)n+=p.length;const u=new Uint8Array(n);let o=0;for(const p of r.parts){u.set(p,o);o+=p.length;}try{return dec.decode(u);}catch(_){throw bad();}};
    const bad=()=>{const e=new Error('백업 파일 구조가 예상과 달라 읽기를 멈췄어.');e.rgSlotCorrupt=true;return e;};
    const isWs=c=>c===32||c===9||c===10||c===13;
    try{
      for(;;){
        const {done,value:chunk}=await reader.read();
        if(done)break;
        read+=chunk.length;
        for(let i=0;i<chunk.length;i++){
          const c=chunk[i];
          if(bomIdx>=0){
            if(bomIdx===0&&c===0xEF){bomIdx=1;continue;}
            if(bomIdx===1){if(c===0xBB){bomIdx=2;continue;}throw bad();}
            if(bomIdx===2){if(c===0xBF){bomIdx=-1;continue;}throw bad();}
            bomIdx=-1;
          }
          if(inStr){
            if(keyBuf&&(esc||c!==Q)){
              if(keyBuf.length>=KEY_MAX)throw bad();
              keyBuf.push(c);
            }
            if(esc)esc=false;
            else if(c===BS)esc=true;
            else if(c===Q){
              inStr=false;
              if(keyBuf){
                const curFrame=stack[stack.length-1];
                let decodedKey;
                try{decodedKey=JSON.parse('"'+dec.decode(new Uint8Array(keyBuf))+'"');}catch(_){throw bad();}
                if(decodedKey.indexOf('\uFEFF')!==-1)throw bad();
                curFrame.key=decodedKey;keyBuf=null;
                if(curFrame.seenKeys){
                  if(curFrame.seenKeys.has(decodedKey))throw bad();
                  curFrame.seenKeys.add(decodedKey);
                }
              }
            }
            continue;
          }
          if(rootClosed){
            if(!isWs(c))throw bad();
            continue;
          }
          const topNow=stack[stack.length-1];
          if(!topNow){
            if(isWs(c))continue;
            if(c!==LB)throw bad();
          }
          const inObjArray=!!(topNow&&(topNow.role==='items'||topNow.role==='slots'));
          const expectingItemsArray=!!(topNow&&!topNow.expectKey&&topNow.key==='items'&&(topNow.role==='slot'||(opt.v3&&topNow.role==='root')));
          const expectingSlotsArray=!!(topNow&&!topNow.expectKey&&topNow.key==='slots'&&!opt.v3&&topNow.role==='root');
          if(c===Q){
            if(inObjArray||expectingItemsArray||expectingSlotsArray)throw bad();
            inStr=true;
            if(topNow&&topNow.t==='o'&&topNow.expectKey&&(topNow.role==='root'||topNow.role==='slot'))keyBuf=[];
            continue;
          }
          if(c===CO){
            if(inObjArray)throw bad();
            if(topNow&&topNow.t==='o')topNow.expectKey=false;
            continue;
          }
          if(c===CM){
            if(inObjArray){
              if(topNow.expect!=='commaOrEnd')throw bad();
              topNow.expect='val';
              continue;
            }
            if(topNow&&topNow.t==='o'){topNow.expectKey=true;topNow.key='';}
            continue;
          }
          if(c===LB||c===LS){
            const parent=topNow;let role='';
            if(!parent){if(c!==LB)throw bad();role='root';}
            else if(expectingItemsArray){
              if(c!==LS||parent.sawItems)throw bad(); // items 비배열 및 중복 키 거부
              parent.sawItems=true;
              role='items';
            }
            else if(expectingSlotsArray){
              if(c!==LS||parent.sawSlots)throw bad(); // v2 slots 비배열 및 중복 키 거부
              parent.sawSlots=true;
              role='slots';
            }
            else if(parent.role==='slots'){if(c!==LB||parent.expect==='commaOrEnd')throw bad();role='slot';}
            else if(parent.role==='items'){if(c!==LB||parent.expect==='commaOrEnd')throw bad();role='item';}
            const frame={t:c===LB?'o':'a',role,key:'',expectKey:c===LB,sawItems:false,sawSlots:false,seenKeys:(role==='root'||role==='slot')?new Set():null};
            if(role==='items'||role==='slots')frame.expect='valOrEnd';
            stack.push(frame);
            if(role==='root'){rootRec=newRec();recOn(rootRec,i);}
            else if(role==='slots')recOff(rootRec,chunk,i);
            else if(role==='slot'){slotIndex++;itemIndex=0;slotRec=newRec();recOn(slotRec,i);}
            else if(role==='items'){if(opt.v3){recOff(rootRec,chunk,i);slotIndex=0;itemIndex=0;}else recOff(slotRec,chunk,i);}
            else if(role==='item'){itemRec=newRec();recOn(itemRec,i);}
            continue;
          }
          if(c===RB||c===RS){
            const top=stack.pop();
            if(!top)throw bad();
            if((c===RB&&top.t!=='o')||(c===RS&&top.t!=='a'))throw bad();
            if(top.role==='item'){
              if(itemRec){recOff(itemRec,chunk,i);const item=parseNoDupJson(recText(itemRec));itemRec=null;if(!item||typeof item!=='object'||Array.isArray(item))throw bad();if(opt.onItem&&(!opt.itemFilter||opt.itemFilter(slotIndex)))await opt.onItem(item,slotIndex,itemIndex);}
              itemIndex++;
              const par=stack[stack.length-1];if(par&&par.role==='items')par.expect='commaOrEnd';
            }else if(top.role==='items'){
              if(top.expect==='val')throw bad();
              recOn(opt.v3?rootRec:slotRec,i);
            }else if(top.role==='slot'){
              if(!top.sawItems)throw bad(); // items 누락 슬롯 거부
              recOff(slotRec,chunk,i);const meta=parseNoDupJson(recText(slotRec));slotRec=null;
              slots.push({meta,count:itemIndex});
              if(opt.onSlotEnd)await opt.onSlotEnd(meta,slotIndex,itemIndex);
              const par=stack[stack.length-1];if(par&&par.role==='slots')par.expect='commaOrEnd';
            }else if(top.role==='slots'){
              if(top.expect==='val')throw bad();
              recOn(rootRec,i);
            }else if(top.role==='root'){
              if(opt.v3&&!top.sawItems)throw bad();
              if(!opt.v3&&!top.sawSlots)throw bad();
              recOff(rootRec,chunk,i);header=parseNoDupJson(recText(rootRec));rootRec=null;rootClosed=true;
              if(opt.v3)slots.push({meta:header,count:itemIndex});
            }
            continue;
          }
          if((inObjArray||expectingItemsArray||expectingSlotsArray)&&!isWs(c))throw bad();
        }
        for(const r of [rootRec,slotRec,itemRec])if(r&&r.on){r.parts.push(chunk.slice(r.start));r.start=0;}
        if(opt.onProgress){const now=Date.now();if(now-lastProg>300){lastProg=now;opt.onProgress(read);}}
      }
    }finally{try{reader.cancel().catch(()=>{});}catch(_){}}
    if(!header||stack.length||inStr){const ce=new Error('백업 파일이 끝까지 온전하지 않아 읽기를 멈췄어.');ce.rgSlotCorrupt=true;throw ce;}
    if(opt.onProgress)opt.onProgress(read);
    return {header,slots,bytes:read};
  }
  // ── Drive v3: 색인 + 슬롯 파일 A/B/C/D 4개 순환 ──
  // 색인이 커밋 지점. 슬롯을 쓰고 검증한 뒤에만 색인을 바꾼다. 순서는 글자가 아니라 세대 번호로 판단한다.
  const RG_V3_SLOTS=['A','B','C','D'];
  const RG_IMG_PAYLOAD_FMT_VER=4;
  function rgV3Base(){const n=rgMainFileName();return n.endsWith('_drive_v2.json')?n.slice(0,-'_drive_v2.json'.length):n.replace(/\.json$/,'');}
  function rgV3IndexName(){return rgV3Base()+'_drive_v3_index.json';}
  function rgV3IndexBackupName(){return rgV3Base()+'_drive_v3_index_backup.json';}
  function rgV3SlotName(letter){return rgV3Base()+'_drive_v3_slot_'+letter+'.json';}
  function rgIsValidV3Gen(g){return typeof g==='number'&&Number.isSafeInteger(g)&&g>=1&&g<Number.MAX_SAFE_INTEGER;}
  function rgV3ValidIndex(d){
    const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
    const text=x=>typeof x==='string'&&x.trim().length>0;
    return obj(d)&&d.kind==='result-gallery-drive-v3-index'&&d.version===3&&obj(d.slots)&&
      (d.latest===undefined||d.latest===null||(typeof d.latest==='string'&&RG_V3_SLOTS.includes(d.latest)))&&
      (d.ref===undefined||Array.isArray(d.ref))&&(d.collections===undefined||Array.isArray(d.collections))&&
      Object.keys(d.slots).every(k=>{
        const e=d.slots[k];
        return e===null||e===undefined||(obj(e)&&text(e.fileId)&&
          typeof e.generation==='number'&&Number.isSafeInteger(e.generation)&&e.generation>=1&&e.generation<Number.MAX_SAFE_INTEGER&&
          typeof e.itemCount==='number'&&Number.isInteger(e.itemCount)&&e.itemCount>=0&&
          (e.collections===undefined||Array.isArray(e.collections))&&
          (e.bytes===undefined||(typeof e.bytes==='number'&&Number.isFinite(e.bytes)&&e.bytes>=0))&&
          (e.stamp===undefined||text(e.stamp)));
      });
  }
  // 네트워크 끊김으로 확인하지 못한 것은 '손상'으로 판정하지 않고 멈춘다(엉뚱한 슬롯을 덮어쓰지 않게).
  function rgV3NetUnknown(what,e){
    const err=new Error(what+' 네트워크 문제로 확인하지 못했어. 백업은 그대로야. 잠시 뒤 다시 시도해줘. ('+((e&&e.message)||e)+')');
    err.rgNetUnknown=true;return err;
  }
  const listSlotFiles=async name=>{
    if(typeof listDriveFilesByName==='function')return await listDriveFilesByName(name);
    const f=await findDriveFileByName(name);
    return f?.id?[f]:[];
  };
  async function rgIsSlotIdReferenced(slotId){
    if(!slotId)return false;
    for(const name of [rgV3IndexName(),rgV3IndexBackupName()]){
      try{
        const files=await listSlotFiles(name);
        for(const f of files){
          if(!f?.id)continue;
          const d=await readDriveFile(f.id);
          if(!rgV3ValidIndex(d)||RG_V3_SLOTS.some(L=>d.slots?.[L]?.fileId===slotId))return true;
        }
      }catch(_){return true;}
    }
    return false;
  }
  // 저장할 때만 v3 색인 두 개와 슬롯 목록을 함께 조회한다. 같은 이름의 파일도 전부 유지한다.
  async function rgListV3Files(fresh=false,signal){
    return await listDriveFilesByName(rgV3Base()+'_drive_v3_',true,fresh,true,signal);
  }
  async function rgCheckSaveIndexes(v3){
    const [files,main,backup]=await Promise.all([rgListV3Files(),driveMainStamp(v3.indexFile),driveMainStamp(v3.backupFile)]);
    const matches=(name,original,stamp,fresh)=>{
      const file=files.find(f=>f.name===name);
      return (file?.id||'')===(original?.id||'')&&stamp===fresh&&(!rgDriveFileStamp(file)||rgDriveFileStamp(file)===stamp);
    };
    if(!matches(rgV3IndexName(),v3.indexFile,v3.indexStamp,main)||
       !matches(rgV3IndexBackupName(),v3.backupFile,v3.backupStamp,backup)){
      throw new Error('저장 중 Drive 백업 색인이 바뀌었어. 목록을 확인하고 다시 저장해줘.');
    }
  }
  async function rgV3Load(localLock=false,listing=null){
    const out={index:null,indexFile:null,backupFile:null,indexStamp:'',backupStamp:'',fromBackup:false,slotStates:{},slotObservedIds:{},slotObservedAllIds:{},slotObservedStamps:{}};
    const listed=listing||(localLock?await rgListV3Files():null);
    if(listed)out.listedFiles=listed;
    [out.indexFile,out.backupFile]=listed?
      [rgV3IndexName(),rgV3IndexBackupName()].map(name=>listed.find(f=>f.name===name)||null):
      await Promise.all([findDriveFileByName(rgV3IndexName()),findDriveFileByName(rgV3IndexBackupName())]);
    
    let mainIndex=null,backupIndex=null;
    // 두 색인은 각각 검증한다. 한쪽의 JSON 손상은 반대쪽 복구를 막지 않는다.
    const reads=listing?await Promise.allSettled([out.indexFile,out.backupFile].map(f=>f?rgNetRetry('색인 읽기',()=>readListedDriveFile(f)):null)):null;
    const listedIndex=i=>{
      if(reads[i].status==='rejected')throw reads[i].reason;
      return reads[i].value;
    };
    if(out.indexFile){
      try{
        out.indexStamp=(typeof rgDriveFileStamp==='function'&&rgDriveFileStamp(out.indexFile))||await rgNetRetry('본 색인 상태 확인',()=>rgReadFileStamp(out.indexFile.id));
      }catch(e){
        if(rgIsTransientOrAuthError(e))throw rgV3NetUnknown('Drive 본 색인 상태를',e);
        out.indexStamp='';
      }
      try{const d=reads?listedIndex(0):await rgNetRetry('본 색인 읽기',()=>localLock?readDriveCopy(out.indexFile,out.indexStamp):readDriveFile(out.indexFile.id));if(rgV3ValidIndex(d))mainIndex=d;}catch(e){if(rgIsTransientOrAuthError(e))throw rgV3NetUnknown('Drive 본 색인을',e);}
    }
    if(out.backupFile){
      try{
        out.backupStamp=(typeof rgDriveFileStamp==='function'&&rgDriveFileStamp(out.backupFile))||await rgNetRetry('예비 색인 상태 확인',()=>rgReadFileStamp(out.backupFile.id));
      }catch(e){
        if(rgIsTransientOrAuthError(e))throw rgV3NetUnknown('Drive 예비 색인 상태를',e);
        out.backupStamp='';
      }
    }
    if(out.backupFile){
      try{const d=reads?listedIndex(1):await rgNetRetry('예비 색인 읽기',()=>localLock?readDriveCopy(out.backupFile,out.backupStamp):readDriveFile(out.backupFile.id));if(rgV3ValidIndex(d))backupIndex=d;}catch(e){if(rgIsTransientOrAuthError(e))throw rgV3NetUnknown('Drive 예비 색인을',e);}
    }
    const idxGen=mainIndex?rgV3MaxGeneration({index:mainIndex}):-1;
    const bakGen=backupIndex?rgV3MaxGeneration({index:backupIndex}):-1;
    if(bakGen>idxGen){out.index=backupIndex;out.fromBackup=true;}
    else if(mainIndex){out.index=mainIndex;out.fromBackup=false;}
    if(!out.index&&(out.indexFile||out.backupFile))throw new Error('Drive 백업 색인을 읽을 수 없어. 기존 백업을 덮어쓰지 않고 중단했어. 불러오기에서 "색인 재구성"을 눌러줘.');
    // 슬롯 네 개의 메타데이터만 병렬로 읽는다. 모든 확인이 끝난 뒤에만 쓰기 단계로 넘어간다.
    const results=await Promise.allSettled(RG_V3_SLOTS.map(async L=>{
      const e=out.index?.slots[L];
      if(!e||!e.fileId){
        const ofs=listed?listed.filter(f=>f.name===rgV3SlotName(L)):await rgNetRetry('슬롯 '+L+' 확인',()=>listSlotFiles(rgV3SlotName(L)));
        const allIds=ofs.map(f=>f.id);
        out.slotObservedAllIds[L]=allIds;
        const orphanId=allIds[0]||'';
        const orphanSt=orphanId?await rgNetRetry('슬롯 '+L+' 상태 확인',()=>rgReadFileStamp(orphanId)):'';
        out.slotStates[L]=allIds.length?'orphan':'empty';
        out.slotObservedIds[L]=orphanId;
        out.slotObservedStamps[L]=orphanSt;
        return;
      }
      // 목록의 ID와 전체 스탬프가 색인과 일치할 때만 중복 GET을 생략한다.
      const known=listed&&listed.find(f=>f.name===rgV3SlotName(L)&&f.id===e.fileId);
      let st=known&&rgDriveFileStamp(known),foundId=e.fileId;
      try{if(!st||st!==e.stamp)st=await rgNetRetry('슬롯 '+L+' 상태 확인',()=>rgReadFileStamp(e.fileId));}
      catch(err){
        if(rgIsTransientOrAuthError(err))throw rgV3NetUnknown('Drive 슬롯 '+L+' 상태를',err);
        st=''; foundId='';
      }
      if(st&&st===e.stamp){
        out.slotObservedAllIds[L]=[foundId];
      }else{
        const files=await rgNetRetry('슬롯 '+L+' 재확인',()=>listSlotFiles(rgV3SlotName(L)));
        const ids=files.map(f=>f.id);
        if(foundId&&!ids.includes(foundId))ids.push(foundId);
        out.slotObservedAllIds[L]=ids;
        if(!foundId&&ids.length){
          foundId=ids[0];
          st=await rgNetRetry('슬롯 '+L+' 상태 확인',()=>rgReadFileStamp(foundId));
        }
      }
      out.slotObservedIds[L]=foundId;
      out.slotObservedStamps[L]=st;
      out.slotStates[L]=(st&&foundId===e.fileId&&st===e.stamp)?'ok':'broken';
    }));
    const failure=results.find(r=>r.status==='rejected');
    if(failure)throw failure.reason;
    out.hasOrphanSlots=RG_V3_SLOTS.some(L=>out.slotStates[L]==='orphan');
    return out;
  }
  function rgV3MaxGeneration(v3){let g=0;for(const L of RG_V3_SLOTS){const e=v3.index?.slots?.[L];if(e&&rgIsValidV3Gen(e.generation)&&e.generation>g)g=e.generation;}return g;}
  function rgV3LatestValid(v3){
    let best=null;
    for(const L of RG_V3_SLOTS){const e=v3.index?.slots?.[L];if(e&&v3.slotStates[L]==='ok'&&(!best||Number(e.generation)>Number(best.entry.generation)))best={letter:L,entry:e};}
    return best;
  }
  function rgV3PickTarget(v3){
    if(!v3.index)return 'A';
    const empty=RG_V3_SLOTS.find(L=>v3.slotStates[L]==='empty');if(empty)return empty;
    const broken=RG_V3_SLOTS.find(L=>v3.slotStates[L]==='broken');if(broken)return broken;
    const orphan=RG_V3_SLOTS.find(L=>v3.slotStates[L]==='orphan');if(orphan)return orphan;
    let pick=RG_V3_SLOTS[0];
    for(const L of RG_V3_SLOTS)if(Number(v3.index.slots[L].generation)<Number(v3.index.slots[pick].generation))pick=L;
    return pick;
  }
  async function rgV3CheckUnchanged(v3){
    const checkMain=async()=>{
      const f=await findDriveFileByName(rgV3IndexName());
      if((f?.id||null)!==(v3.indexFile?.id||null))throw new Error('저장 중 Drive 백업 색인이 바뀌었어. 다시 저장해줘.');
      if(f){
        const curSt=await rgReadFileStamp(f.id);
        if(!curSt||curSt!==v3.indexStamp)throw new Error('다른 저장 작업이 백업 색인을 변경했거나 검증 정보를 받지 못했어. 다시 저장해줘.');
      }
    };
    const checks=await Promise.allSettled([checkMain(),rgV3CheckBackupUnchanged(v3)]);
    for(const check of checks)if(check.status==='rejected')throw check.reason;
  }
  async function rgV3CheckBackupUnchanged(v3){
    const f=await findDriveFileByName(rgV3IndexBackupName());
    if((f?.id||null)!==(v3.backupFile?.id||null))throw new Error('저장 중 Drive 예비 색인 파일이 바뀌었어. 예비 색인 덮어쓰기를 중단했어.');
    if(f){
      const curSt=await rgReadFileStamp(f.id);
      if(!curSt||curSt!==v3.backupStamp)throw new Error('다른 저장 작업이 예비 색인을 변경했거나 검증 정보를 받지 못했어. 예비 색인 덮어쓰기를 중단했어.');
    }
  }
  async function rgV3SlotBlob(header,items,letter){
    const h=JSON.stringify(header);
    const parts=[new Blob([h.slice(0,-1)+',"items":['])];
    for(let i=0;i<items.length;i++){
      parts.push(new Blob([(i?',':'')+JSON.stringify(items[i])]));
      if(i%128===0){
        rgRecordSaveStage('슬롯 '+letter+' 본문 구성',i,items.length);
        setStatus('슬롯 '+letter+' 본문 구성 ('+i+'/'+items.length+')','loading');
        await new Promise(resolve=>setTimeout(resolve,0));
      }
    }
    parts.push(new Blob([']}']));
    return new Blob(parts,{type:'application/json'});
  }

  function rgFormatSavedAt(iso){
    if(!iso)return '저장 시각 불명';
    const d=new Date(iso);if(isNaN(d))return '저장 시각 불명';
    return d.toLocaleString('ko-KR',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  }
  function rgActionButton(title,info,onClick){
    const b=document.createElement('button');b.type='button';b.className='drive-slot';
    const box=document.createElement('div');
    const t=document.createElement('b');t.textContent=title;
    const i=document.createElement('span');i.textContent=info||'';
    box.append(t,i);b.appendChild(box);
    const arrow=document.createElement('i');arrow.textContent='›';b.appendChild(arrow);
    b.onclick=async()=>{try{await onClick();}catch(e){setStatus((e&&e.message)||String(e),'err');}};
    return b;
  }
  function rgMb(n){return (n/1048576).toFixed(0)+'MB';}
  // v2 메인을 스트리밍으로 읽어 슬롯 목록을 보여주고, 고른 슬롯을 카드 단위로 복원한다.
  async function rgListV2SlotsStreaming(file,initialRev){
    const listStartRev=typeof initialRev==='string'?initialRev:readCurrentAppRev();
    const total=Number(file.size)||0;
    setStatus('구형 백업(v2) 목록 읽는 중… (파일 전체를 나눠 읽어서 시간이 조금 걸려)','loading');
    const listStampBefore=await rgNetRetry('구형 백업(v2) 상태 확인',()=>rgReadFileStamp(file.id));
    const result=await rgStreamMainSlots(file.id,{onProgress:read=>setStatus('구형 백업(v2) 목록 읽는 중… '+rgMb(read)+(total?' / '+rgMb(total):''),'loading')});
    const listStampAfter=await rgNetRetry('구형 백업(v2) 상태 재확인',()=>rgReadFileStamp(file.id));
    if(!listStampBefore||!listStampAfter||listStampBefore!==listStampAfter){
      setStatus('구형 백업(v2) 파일의 검증 정보(stamp)를 확인하지 못했거나 목록 읽는 도중 변경됐어. 다시 열어 확인해줘.','err');
      return;
    }
    const expectedStamp=listStampBefore;
    if(!result.slots.length){setStatus('저장된 슬롯이 비어 있어.','err');return;}
    setStatus('구형 백업(v2) 슬롯 '+result.slots.length+'개. 불러올 슬롯을 골라줘. 현재 로컬 데이터는 덮어써져.','');
    const list=q('#drive-slot-list');list.innerHTML='';
    result.slots.forEach((slot,i)=>{
      const info=rgFormatSavedAt(slot.meta.savedAt)+' · '+(slot.meta.device||'기기 불명')+' · 카드 '+slot.count+'개';
      list.appendChild(rgActionButton((i===0?'📦 v2 최신':'📦 v2 슬롯 '+(i+1)),info,async()=>{
        if(!await driveConfirm('현재 로컬 데이터를 구형 백업(v2) 슬롯 '+(i+1)+'('+rgFormatSavedAt(slot.meta.savedAt)+' · 카드 '+slot.count+'개)으로 덮어쓸까?'))return;
        if(rgDriveUploading)throw new Error('Drive 저장이 끝난 뒤 다시 시도해줘.');
        await applyDriveStateRG({itemCount:slot.count,rgStreamItems:async handle=>{
          const stBefore=await rgNetRetry('구형 백업(v2) 복원 전 검증',()=>rgReadFileStamp(file.id));
          if(!stBefore||stBefore!==expectedStamp)throw new Error('구형 백업(v2) 파일이 목록 조회 이후 변경됐거나 손상돼 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어. 목록을 다시 열어 확인해줘.');
          const r=await rgStreamMainSlots(file.id,{itemFilter:si=>si===i,onItem:async(it,si)=>{if(si===i)await handle(it);}});
          const stAfter=await rgNetRetry('구형 백업(v2) 복원 후 검증',()=>rgReadFileStamp(file.id));
          if(!stAfter||stAfter!==expectedStamp||stAfter!==stBefore)throw new Error('구형 백업(v2) 파일이 복원 도중 변경됐거나 손상돼 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어. 목록을 다시 열어 확인해줘.');
          const curSlot=r&&Array.isArray(r.slots)?r.slots[i]:null;
          const savedMismatch=Boolean(slot.meta&&slot.meta.savedAt)&&curSlot?.meta?.savedAt!==slot.meta.savedAt;
          const countMismatch=!curSlot||curSlot.count!==slot.count;
          if(savedMismatch||countMismatch){
            throw new Error('구형 백업(v2) 파일이 목록 조회 후 변경돼 복원을 중단했어. 목록을 다시 열어 확인해줘.');
          }
          return {collections:curSlot?.meta?.collections||r?.header?.collections||slot?.meta?.collections||[]};
        }},{expectedStartRev:listStartRev});
        setStatus('Drive 불러오기 완료. (구형 v2 슬롯 '+(i+1)+')','ok');safeToast('☁️ Drive 불러오기 완료');closeModal();
      }));
    });
  }
  // v3 슬롯 파일 하나를 카드 단위로 흘려 읽으며 복원한다. 파일이 끝까지 온전하고 선택한 세대와 일치해야 로컬에 반영된다.
  async function rgValidateDriveV3Card(src,seenCardIds){
    const fail=msg=>{const ce=new Error(msg);ce.rgSlotCorrupt=true;throw ce;};
    const obj=x=>x&&typeof x==='object'&&!Array.isArray(x);
    const cid=rgNormCardId(src?.id);
    if(!obj(src)||!cid)fail('카드 ID 형식 오류');
    if(seenCardIds.has(cid))fail('카드 ID 중복');
    seenCardIds.add(cid);
    const checkImage=img=>{
      const tk=rgNormHex64(img.thumbKey),rh=rgNormHex64(img.rgThumbHash);
      if(img.rgHashConflict||rgHasInvalidInline(img)||(img.thumbStripped!==undefined&&typeof img.thumbStripped!=='boolean')||(rgHasRawHash(img.thumbKey)&&!tk)||(rgHasRawHash(img.rgThumbHash)&&!rh)||(tk&&rh&&tk!==rh))fail('이미지 또는 해시 오류');
    };
    checkImage(src);
    const subs=src.subs===undefined?[]:src.subs,ids=new Set();
    if(!Array.isArray(subs))fail('subs 형식 오류');
    for(let i=0;i<subs.length;i++){
      const sb=subs[i];
      if(!Object.prototype.hasOwnProperty.call(subs,i)||!obj(sb))fail('subs 원소 오류');
      if('id' in sb&&sb.id!=null){
        if(typeof sb.id!=='string'&&!Number.isFinite(sb.id))fail('보조 이미지 ID 형식 오류');
        const id=rgNormSubId(sb.id);
        if(id){if(ids.has(id))fail('보조 이미지 ID 중복');ids.add(id);}
      }
      checkImage(sb);
    }
    const hasCompleteInline=!!(src.thumb&&typeof src.thumb==='string'&&subs.every(s=>typeof s.thumb==='string'&&s.thumb.length>0));
    if(src.imageUploadError===true&&!hasCompleteInline)fail('이미지 업로드 누락');
    if('imageFileId' in src&&src.imageFileId!==undefined&&src.imageFileId!==null&&src.imageFileId!==''&&(typeof src.imageFileId!=='string'||!src.imageFileId.trim()))fail('이미지 파일 ID 형식 오류');
    const imgFileId=typeof src.imageFileId==='string'?src.imageFileId.trim():'';
    if(!src.imagesStripped||!imgFileId)for(const img of [src,...subs]){
      const expectedHash=rgNormHex64(img.thumbKey)||rgNormHex64(img.rgThumbHash);
      if(expectedHash&&typeof img.thumb==='string'&&img.thumb.length>0){
        const actualHash=rgNormHex64(await rgSha256(img.thumb));
        if(!actualHash||actualHash!==expectedHash)fail('인라인 이미지와 선언 해시 불일치');
      }
    }
    if(!imgFileId){
      const sigStr=typeof src.imageSig==='string'?src.imageSig.trim():'';
      const sigIsEmpty=sigStr==='sha256:d45246537c66f2241817fbb95efdbfdd48ef0ff6067e1e79a6378b490a1ad5d1'||sigStr==='m:0|'||/^m:0(\|[^|]*:0)*$/.test(sigStr);
      const sigIndicatesVisual=!!sigStr&&!sigIsEmpty;
      const localKeys=!!(rgDeclaredThumbKey(src)||subs.some(s=>rgDeclaredThumbKey(s)));
      const explicitlyNoVisual=src.imageHadVisual===false||sigIsEmpty;
      const hadVisual=!!src.imageHadVisual||!!src.imageUploadError||sigIndicatesVisual||(src.imagesStripped===true&&!explicitlyNoVisual);
      if((localKeys||src.imagesStripped||(!hasCompleteInline&&(src.imageHadVisual===true||src.imageUploadError===true||sigIndicatesVisual)))&&hadVisual&&(!localKeys||src.imageUploadError||sigIndicatesVisual))fail('이미지 참조 누락');
      const hasUsableInline=img=>!src.imagesStripped&&typeof img.thumb==='string'&&img.thumb.length>0;
      const missing=img=>(img.thumbStripped===true||!!rgNormHex64(img.rgThumbHash))&&!hasUsableInline(img)&&!rgDeclaredThumbKey(img);
      if(missing(src)||subs.some(missing))fail('썸네일 또는 선언 해시 참조 누락');
    }
  }
  async function rgRestoreV3Slot(letter,entry,opts){
    if(rgDriveUploading||rgDriveRecovering||rgDriveRestoring)throw new Error('진행 중인 Drive 작업이 끝난 뒤 다시 시도해줘.');
    const expectedStamp=entry&&typeof entry.stamp==='string'?entry.stamp.trim():'';
    if(!entry?.fileId||!expectedStamp)throw new Error('슬롯 '+letter+'의 검증 정보(stamp)가 없어 복원을 중단했어. 목록을 다시 열어 확인해줘.');
    const total=Number(entry.bytes)||0;
    await applyDriveStateRG({itemCount:entry.itemCount,rgStreamItems:async handle=>{
      const stBefore=await rgNetRetry('슬롯 '+letter+' 복원 전 검증',()=>rgReadFileStamp(entry.fileId));
      if(!stBefore||stBefore!==expectedStamp)throw new Error('슬롯 '+letter+' 파일이 목록 조회 이후 변경됐거나 손상돼 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어. 목록을 다시 열어 확인해줘.');
      const seenCardIds=new Set();
      const r=await rgStreamMainSlots(entry.fileId,{v3:true,onItem:async it=>{await rgValidateDriveV3Card(it,seenCardIds);return handle(it);},
        onProgress:read=>setStatus('슬롯 '+letter+' 읽는 중… '+rgMb(read)+(total?' / '+rgMb(total):''),'loading')});
      const stAfter=await rgNetRetry('슬롯 '+letter+' 복원 후 검증',()=>rgReadFileStamp(entry.fileId));
      if(!stAfter||stAfter!==expectedStamp||stAfter!==stBefore)throw new Error('슬롯 '+letter+' 파일이 복원 도중 변경됐거나 손상돼 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어. 목록을 다시 열어 확인해줘.');
      const h=r.header;
      const genMismatch=!rgIsValidV3Gen(entry.generation)||!rgIsValidV3Gen(h?.generation)||h.generation!==entry.generation;
      const savedMismatch=Boolean(entry.savedAt)&&h?.savedAt!==entry.savedAt;
      const entryCountBad=entry.itemCount!=null&&(typeof entry.itemCount!=='number'||!Number.isInteger(entry.itemCount)||entry.itemCount<0);
      const countMismatch=typeof h?.itemCount!=='number'||!Number.isInteger(h.itemCount)||h.itemCount<0||entryCountBad||r.slots[0]?.count!==h.itemCount||(entry.itemCount!=null&&r.slots[0]?.count!==entry.itemCount);
      const verMismatch=h?.version!==3;
      const collectionsMismatch=h?.collections!==undefined&&!Array.isArray(h.collections);
      const appFileMismatch=typeof rgV3SlotName==='function'&&h?.appFile!==rgV3SlotName(letter);
      const deviceMismatch=Boolean(entry.device)&&h?.device!==entry.device;
      if(h?.kind!=='result-gallery-drive-v3-slot'||verMismatch||collectionsMismatch||appFileMismatch||h.letter!==letter||genMismatch||savedMismatch||deviceMismatch||countMismatch){
        throw new Error('슬롯 '+letter+' 파일이 선택한 백업 세대와 일치하지 않거나 온전하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
      }
      return {collections:h.collections||[]};
    }},opts);
  }
  async function rgDeleteV2(file){
    if(rgDriveUploading||rgDriveRecovering)throw new Error('진행 중인 저장/복구가 끝난 뒤 다시 눌러줘.');
    const v3=await rgV3Load();
    if(!v3.index||rgV3MaxGeneration(v3)<2||!rgV3LatestValid(v3))throw new Error('v3 저장이 2번 이상 성공한 뒤에만 정리할 수 있어.');
    const size=formatBytes(Number(file.size)||0);
    if(!await driveConfirm('구형 백업(v2) 메인 파일을 Drive에서 삭제할까?\n파일: '+file.name+'\n크기: '+size+'\n\nv3 슬롯과 이미지 파일은 지우지 않아.\n이 삭제는 되돌릴 수 없어.'))return;
    await driveFetch(DRIVE_API+'/'+encodeURIComponent(file.id),{method:'DELETE'});
    await rgListSlotsRG();
    setStatus('구형 백업(v2) 메인 파일을 삭제했어.\n삭제한 파일: '+file.name+' ('+size+')\nv3 슬롯과 이미지 파일은 그대로야.','ok');
  }
  // 색인 2개가 모두 읽히지 않을 때: 슬롯 파일을 끝까지 읽어 자기 정보로 색인을 다시 만든다. 슬롯·이미지는 바꾸지 않는다.
  // 재구성 시작 시점의 색인·슬롯 스냅샷을 기록해 도중 타 기기가 새 세대를 저장한 경우 덮어쓰지 않고 중단한다.
  async function rgV3RebuildIndex(){
    if(rgDriveUploading||rgDriveRecovering)throw new Error('진행 중인 저장/복구가 끝난 뒤 다시 눌러줘.');
    if(!await driveConfirm('슬롯 파일 A~D를 끝까지 읽어 색인을 다시 만들까?\n슬롯 파일과 이미지는 바꾸지 않고, 색인 파일 2개만 새로 써.'))return;
    if(rgDriveUploading||rgDriveRecovering||rgDriveRestoring)throw new Error('진행 중인 작업이 끝난 뒤 다시 눌러줘.');
    rgDriveUploading=true;try{window.rgDriveSaveBusy=true;}catch(_){}
    let commit;
    try{
      const snapMeta=async name=>{
        const f=await findDriveFileByName(name);
        if(!f?.id)return {id:'',stamp:''};
        const st=await rgNetRetry(name+' 상태 확인',()=>rgReadFileStamp(f.id));
        return {id:f.id,stamp:st||'',size:Number(f.size)||0};
      };
      const initIdx=await snapMeta(rgV3IndexName());
      const initBak=await snapMeta(rgV3IndexBackupName());
      const observedSlots={};
      const found={},notes=[];
      const readCandidate=async(L,f,preStamp)=>{
        let parsedSlot=null;
        try{
          const seenCardIds=new Set();
          const refs=[];const total=Number(f.size)||0;
          const r=await rgStreamMainSlots(f.id,{v3:true,onItem:async it=>{await rgValidateDriveV3Card(it,seenCardIds);refs.push([it.id,it.imageFileId||'',it.imageSig||'',it.rgImageRevision??null,it.rgTrackingVersion??null,it.imageStamp||'',Number(it.rgImageFormatVer)||0,typeof it.rgImageOwnerProof==='string'?it.rgImageOwnerProof:'']);},
            onProgress:read=>setStatus('색인 재구성: 슬롯 '+L+' 확인 중… '+rgMb(read)+(total?' / '+rgMb(total):''),'loading')});
          const h=r.header;
          if(h?.kind!=='result-gallery-drive-v3-slot'||h?.version!==3||(typeof rgV3SlotName==='function'&&h?.appFile!==rgV3SlotName(L))||h.letter!==L||!rgIsValidV3Gen(h.generation)||typeof h.itemCount!=='number'||!Number.isInteger(h.itemCount)||h.itemCount<0||r.slots[0]?.count!==h.itemCount||(h.collections!==undefined&&!Array.isArray(h.collections))){
            const ce=new Error('자기 정보와 내용이 맞지 않음');ce.rgSlotCorrupt=true;throw ce;
          }
          parsedSlot={h,refs};
        }catch(e){
          // 명확한 JSON/슬롯 형식 손상일 때만 null 슬롯으로 제외하고, 네트워크·스트림·인증·기타 오류는 전부 중단한다.
          const isConfirmedCorrupt=(e instanceof SyntaxError)||!!(e&&e.rgSlotCorrupt);
          if(!isConfirmedCorrupt||rgIsTransientOrAuthError(e)){
            throw new Error('슬롯 '+L+' 읽기 중 오류가 발생해 색인 재구성을 중단했어. 기존 파일은 변경하지 않았어: '+((e&&e.message)||e));
          }
          notes.push('슬롯 '+L+' ('+f.id+'): '+((e&&e.message)||e));
          const corruptStamp=await rgNetRetry('슬롯 '+L+' 상태 확인',()=>rgReadFileStamp(f.id));
          if(!preStamp||!corruptStamp||corruptStamp!==preStamp){
            throw new Error('색인 재구성 중 슬롯 '+L+' 파일이 변경돼 재구성을 중단했어. 기존 파일은 변경하지 않았어.');
          }
          return null;
        }
        if(parsedSlot){
          // 스탬프 메타 조회 오류(SyntaxError 포함)는 슬롯 자체 손상으로 오판하지 않고 즉시 중단한다.
          const stamp=await rgReadFileStamp(f.id);
          if(!preStamp||!stamp||stamp!==preStamp)throw new Error('슬롯 '+L+' 스탬프 정보가 없거나 읽는 중 변경돼 색인 재구성을 중단했어. 기존 파일은 변경하지 않았어.');
          const {h,refs}=parsedSlot;
          return {entry:{fileId:f.id,generation:h.generation,savedAt:h.savedAt,device:h.device,app:h.app,itemCount:h.itemCount,bytes:Number(f.size)||0,stamp},refs};
        }
      };
      for(const L of RG_V3_SLOTS){
        const files=await listSlotFiles(rgV3SlotName(L));
        const stamps=new Map();
        observedSlots[L]={ids:files.map(f=>f.id),stamps};
        found[L]=null;
        for(const f of files){
          const preStamp=await rgNetRetry('슬롯 '+L+' 사전 상태 확인',()=>rgReadFileStamp(f.id));
          const candidate=await readCandidate(L,f,preStamp);
          stamps.set(f.id,preStamp);
          if(candidate&&(!found[L]||Number(candidate.entry.generation)>Number(found[L].entry.generation)))found[L]=candidate;
        }
      }
      const slotChanged=async L=>{
        const files=await listSlotFiles(rgV3SlotName(L));
        const {ids,stamps}=observedSlots[L];
        if(files.length!==ids.length)return true;
        for(const f of files){
          if(!stamps.has(f.id)||await rgReadFileStamp(f.id)!==stamps.get(f.id))return true;
        }
        return false;
      };
      let latest=null;
      for(const L of RG_V3_SLOTS)if(found[L]&&(!latest||Number(found[L].entry.generation)>Number(found[latest].entry.generation)))latest=L;
      if(!latest)throw new Error('온전한 슬롯 파일을 찾지 못해 색인을 만들 수 없어.'+(notes.length?'\n'+notes.join('\n'):''));
      const idx={version:3,kind:'result-gallery-drive-v3-index',appFile:rgV3IndexName(),updatedAt:nowIso(),latest,slots:{},ref:found[latest].refs,rebuiltAt:nowIso()};
      for(const L of RG_V3_SLOTS)idx.slots[L]=found[L]?found[L].entry:null;
      const blob=new Blob([JSON.stringify(idx)],{type:'application/json'});
      const expectedMeta={idx:initIdx,bak:initBak};
      const checkRebuildUnchanged=async()=>{
        for(const L of RG_V3_SLOTS){
          if(await slotChanged(L)){
            throw new Error('색인 재구성 중 다른 기기에서 슬롯 '+L+' 파일이 변경돼 재구성을 중단했어. 기존 백업은 그대로야.');
          }
        }
        for(const [name,exp] of [[rgV3IndexName(),expectedMeta.idx],[rgV3IndexBackupName(),expectedMeta.bak]]){
          const curTarget=await snapMeta(name);
          if(curTarget.id!==exp.id||(curTarget.id&&(!curTarget.stamp||curTarget.stamp!==exp.stamp))){
            throw new Error('색인 재구성 중 다른 기기에서 '+name+' 파일이 변경돼 덮어쓰기를 중단했어. 기존 백업은 그대로야.');
          }
        }
      };
      const idxMaxGen=d=>RG_V3_SLOTS.reduce((m,L)=>Math.max(m,Number(d?.slots?.[L]?.generation)||0),0);
      const rebuiltMaxGen=idxMaxGen(idx);
      commit=await acquireDriveCommit();
      for(const [key,name] of [['idx',rgV3IndexName()],['bak',rgV3IndexBackupName()]]){
        const initSnap=expectedMeta[key];
        await rgNetRetry(name+' 변경 확인',()=>checkRebuildUnchanged());
        await commit.verify();
        const w=await rgWriteMainBlobRetry(name+' 저장',initSnap.id||null,blob,name,async()=>{
          try{await checkRebuildUnchanged();return null;}
          catch(e){
            const curF=initSnap.id?{id:initSnap.id}:(await findDriveFileByName(name));
            if(curF?.id&&await rgVerifyMainBlob(curF.id,blob))return {id:curF.id,name};
            throw e;
          }
        });
        if(!w?.id||!await rgNetRetry(name+' 검증',()=>rgVerifyMainBlob(w.id,blob)))throw new Error(name+' 저장 후 검증 내용이 일치하지 않아.');
        // 본색인·예비색인 모두 쓰기 직후 타 기기 동시 저장(슬롯 또는 상대 색인 변경)을 즉시 검증하고,
        // 더 최신 세대가 발견되면 방금 쓴 파일을 상대 최신 색인으로 즉시 복구해 본·예비 세대 불일치를 원천 차단한다.
        const peerKey=key==='idx'?'bak':'idx';
        const peerName=key==='idx'?rgV3IndexBackupName():rgV3IndexName();
        let postConflict=false;
        for(const L of RG_V3_SLOTS){
          if(await slotChanged(L)){postConflict=true;break;}
        }
        const curPeerSnap=await snapMeta(peerName);
        if(curPeerSnap.id!==expectedMeta[peerKey].id||(curPeerSnap.id&&(!curPeerSnap.stamp||curPeerSnap.stamp!==expectedMeta[peerKey].stamp))){postConflict=true;}
        if(postConflict){
          let repairErr=null;
            try{
              let writtenTargetStamp=rgDriveFileStamp(w)||await rgNetRetry(name+' 복구 전 상태 확인',()=>rgReadFileStamp(w.id));
              if(!writtenTargetStamp)throw new Error(name+' 복구 전 스탬프가 없어.');
              const readLatestPeer=async()=>{
                const snap=await snapMeta(peerName);
                if(!snap.id)return null;
                const data=await readDriveFile(snap.id);
                return rgV3ValidIndex(data)?{snap,data,gen:idxMaxGen(data)}:null;
              };
              let latestPeer=await rgNetRetry(name+' 최신 세대 확인',()=>collectNewerIndex(idx,rebuiltMaxGen));
              if(latestPeer&&latestPeer.gen>rebuiltMaxGen){
                let repairBlob=new Blob([JSON.stringify(latestPeer.data)],{type:'application/json'});
                const repair=async round=>{
                  const freshPeer=await readLatestPeer();
                  if(freshPeer&&freshPeer.gen>latestPeer.gen){
                    latestPeer=freshPeer;
                    repairBlob=new Blob([JSON.stringify(latestPeer.data)],{type:'application/json'});
                  }
                  const curWStamp=await rgReadFileStamp(w.id);
                  if(!curWStamp)throw new Error(name+' 복구 대상 스탬프가 없어.');
                  if(curWStamp!==writtenTargetStamp){
                    const curWData=await readDriveFile(w.id);
                    if(rgV3ValidIndex(curWData)&&idxMaxGen(curWData)>=latestPeer.gen){
                      latestPeer={data:curWData,gen:idxMaxGen(curWData)};
                      repairBlob=new Blob([JSON.stringify(curWData)],{type:'application/json'});
                      return {id:w.id,name}; // 이미 타 기기가 최신 세대(또는 동등 이상)로 갱신 완료함 → 덮어쓰지 않고 중단
                    }
                    throw new Error(name+' 파일이 복구 재시도 중 예상치 못하게 변경돼 덮어쓰기를 중단했어.');
                  }
                  const rw=await rgWriteMainBlob(w.id,repairBlob,name);
                  if(!rw?.id)throw new Error(name+' 복구 대상 ID가 없어.');
                  const nextStamp=await rgReadFileStamp(rw.id);
                  if(!nextStamp||!await rgVerifyMainBlob(rw.id,repairBlob))throw new Error(name+' 최신 세대 복구 검증에 실패했어.');
                  const after=await collectNewerIndex(latestPeer.data,latestPeer.gen);
                  if(after.gen<=latestPeer.gen)return rw;
                  if(round>=3)throw new Error(name+' 복구 3회 후에도 더 높은 세대가 발견됐어.');
                  latestPeer=after;
                  repairBlob=new Blob([JSON.stringify(after.data)],{type:'application/json'});
                  writtenTargetStamp=nextStamp;
                  return null;
                };
                for(let round=1;round<=3;round++){
                  if(await rgNetRetry(name+' 최신 세대 복구',()=>repair(round)))break;
                }
                if(key==='bak'&&expectedMeta.idx.id&&expectedMeta.idx.stamp){
                  const curIdxSt=await rgReadFileStamp(expectedMeta.idx.id);
                  if(curIdxSt&&curIdxSt===expectedMeta.idx.stamp){
                    const iw=await rgWriteMainBlob(expectedMeta.idx.id,repairBlob,rgV3IndexName());
                    if(iw?.id!==expectedMeta.idx.id||!await rgVerifyMainBlob(iw.id,repairBlob))throw new Error('본 색인 동반 복구 검증에 실패했어.');
                  }
                }
              }
              async function collectNewerIndex(baseIdx,baseGen){
                  const peer=await readLatestPeer();
                  const base=peer&&peer.gen>=baseGen?peer.data:baseIdx;
                  const baseMax=idxMaxGen(base),slots={...(base.slots||{})};
                  let bestGen=baseMax,latest=base.latest,ref=base.ref;
                  for(const L of RG_V3_SLOTS){
                    for(const f of await listSlotFiles(rgV3SlotName(L))){
                      const stamp=await rgReadFileStamp(f.id);
                      if(stamp&&stamp===observedSlots[L].stamps.get(f.id))continue;
                      const candidate=await readCandidate(L,f,stamp);
                      if(!candidate)continue;
                      const gen=Number(candidate.entry.generation);
                      if(gen<=baseMax||gen<=Number(slots[L]?.generation||0))continue;
                      slots[L]=candidate.entry;
                      if(gen>bestGen){bestGen=gen;latest=L;ref=candidate.refs;}
                    }
                  }
                  const nextData=bestGen>baseMax?{...base,slots,latest,ref,updatedAt:nowIso()}:base;
                  return {data:nextData,gen:idxMaxGen(nextData)};
              }
            }catch(re){repairErr=re;}
          if(repairErr){
            throw new Error('색인 재구성 중 타 기기 변경이 감지돼 '+name+' 최신 세대 복구를 시도했으나 실패했어. 목록을 다시 열어 확인해줘: '+((repairErr&&repairErr.message)||repairErr));
          }
          throw new Error('색인 재구성 중 다른 기기에서 더 최신 백업이 저장돼 세대 불일치를 복구·방지하고 중단했어.');
        }
        const newSt=await rgNetRetry(name+' 상태 확인',()=>rgReadFileStamp(w.id));
        if(!newSt)throw new Error(name+' 저장 후 스탬프를 확인하지 못했어.');
        expectedMeta[key]={id:w.id,stamp:newSt};
      }
      const kept=RG_V3_SLOTS.filter(L=>idx.slots[L]).map(L=>L+'(세대 '+idx.slots[L].generation+')').join(' · ');
      setStatus('색인 재구성 완료.\n보관 중인 슬롯: '+kept+(notes.length?'\n제외한 슬롯:\n'+notes.join('\n'):''),'ok');
    }finally{
      if(commit)await commit.release();
      rgDriveUploading=false;
      try{window.rgDriveSaveBusy=false;if(typeof window.onResultGalleryDriveSaveEnd==='function')window.onResultGalleryDriveSaveEnd();}catch(_){}
    }
  }
  // 다른 저장본 한 개만 명시적으로 삭제한다. 이름으로 삭제 대상을 다시 고르지 않는다.
  async function rgCheckExtraSlotFile(file,L){
    // 기존 v3 작성기가 쓰는 머리말만 확인한다. 서버가 범위 요청을 무시해도 본문 전체를 받지 않는다.
    const prefix=JSON.stringify({version:3,kind:'result-gallery-drive-v3-slot',appFile:rgV3SlotName(L),letter:L}).slice(0,-1)+',';
    const expected=new TextEncoder().encode(prefix);
    const res=await driveFetch(DRIVE_API+'/'+encodeURIComponent(file.id)+'?alt=media',
      {cache:'no-store',headers:{Range:'bytes=0-'+(expected.length-1)}});
    const reader=res.body?.getReader();
    if(!reader)return false;
    let offset=0;
    try{
      while(offset<expected.length){
        const {value,done}=await reader.read();
        if(done)return false;
        for(let i=0;i<value.length&&offset<expected.length;i++,offset++)if(value[i]!==expected[offset])return false;
      }
      return true;
    }finally{try{await reader.cancel();}catch(_){}}
  }
  async function rgDeleteExtraSlot(v3,L,file,label,button){
    const stamp=rgDriveFileStamp(file),id=file.id,name=rgV3SlotName(L);
    const fail='정상 슬롯 4개와 삭제 대상을 확실히 구분할 수 없어 삭제를 중단했어. 백업 목록을 다시 열어줘.';
    if(!RG_V3_SLOTS.includes(L)||!stamp||!/^[-\w]+$/.test(id)||file.name!==name)throw new Error(fail);
    const check=files=>{
      const view=rgSlotWindow(v3.index,files,v3.indexFile,v3.backupFile);
      const f=view?.byId.get(id);
      if(!f||view.keep.has(id)||f.name!==name||rgDriveFileStamp(f)!==stamp||f.modifiedTime!==file.modifiedTime)throw new Error(fail);
    };
    const busy=()=>rgDriveUploading||rgDriveRecovering||rgDriveRestoring||driveRestoreBusy;
    if(busy())throw new Error('진행 중인 Drive 작업이 끝난 뒤 다시 시도해줘.');
    const detail=label+'\n'+rgFormatSavedAt(file.modifiedTime)+' · '+formatBytes(Number(file.size)||0);
    if(!await driveConfirm(detail+'\n\n이 다른 저장본 한 개를 영구 삭제할까?\n정상 슬롯 A~D와 이미지 파일은 유지돼.\n삭제한 저장본은 되돌릴 수 없어.','영구 삭제'))return false;
    return await withDriveSaveLock(async localLock=>{
      if(!button.isConnected||busy())throw new Error('목록이 바뀌었거나 다른 작업이 진행 중이야. 다시 확인해줘.');
      rgDriveUploading=true;
      let commit;
      try{
        setStatus('정상 슬롯 4개와 다른 저장본을 확인하는 중…','loading');
        if(!localLock)commit=await acquireDriveCommit();
        check(await rgListV3Files(true));
        // 목록을 연 뒤 바뀐 색인, 다른 파일을 가리키는 예비 색인, 중복 키는 모두 거부한다.
        const [main,backup,validBody]=await Promise.all([
          readDriveFile(v3.indexFile.id,null,true),readDriveFile(v3.backupFile.id,null,true),rgCheckExtraSlotFile(file,L)
        ]);
        if(!validBody||main?.appFile!==rgV3IndexName()||!rgJsonEqual(main,v3.index)||!rgJsonEqual(main,backup)||
           main.ref?.some(r=>r?.[1]===id))throw new Error(fail);
        if(commit)await commit.verify();
        const protectedFiles=[v3.indexFile,v3.backupFile,...RG_V3_SLOTS.map(k=>{
          const e=main.slots[k];return {id:e.fileId,stamp:e.stamp};
        })];
        const stamps=await Promise.all(protectedFiles.map(f=>rgReadFileStamp(f.id,true)));
        if(protectedFiles.some((f,i)=>stamps[i]!== (f.stamp||rgDriveFileStamp(f))))throw new Error(fail);
        const [fresh,actual]=await Promise.all([
          rgListV3Files(true),
          driveFetch(DRIVE_API+'/'+encodeURIComponent(id)+'?fields=id,name,version,md5Checksum,size,trashed',{cache:'no-store'}).then(r=>r.json())
        ]);
        check(fresh);
        if(!button.isConnected||actual.id!==id||actual.name!==name||actual.trashed||rgDriveFileStamp(actual)!==stamp)throw new Error(fail);
        try{await driveFetch(DRIVE_API+'/'+encodeURIComponent(id),{method:'DELETE'});}
        catch(e){throw new Error('삭제 결과를 확인하지 못했어. 다시 삭제하기 전에 백업 목록을 열어 확인해줘. '+(e.message||e));}
        setStatus(label+' 삭제 완료. 정상 슬롯 4개와 이미지 파일은 그대로야.','ok');
        return true;
      }finally{
        if(commit)await commit.release();
        rgDriveUploading=false;
      }
    });
  }
  function rgExtraSlotRow(v3,L,file,label,restore){
    const row=document.createElement('div'),button=document.createElement('button');
    row.className='drive-extra-row';
    button.type='button';button.className='drive-extra-delete';button.textContent='삭제';
    button.setAttribute('aria-label',label+' 삭제');
    button.onclick=async()=>{
      if(button.disabled)return;
      button.disabled=true;
      try{
        if(await rgDeleteExtraSlot(v3,L,file,label,button)){
          const more=row.closest('details');
          row.remove();
          if(more){
            const n=more.querySelectorAll('.drive-extra-row').length;
            const summary=more.querySelector('summary');
            summary.textContent=(n?'다른 저장본 '+n+'개 · ':'')+'구형 백업 및 관리';
            summary.focus({preventScroll:true});
          }
        }
      }catch(e){setStatus(e.message||String(e),'err');}
      finally{button.disabled=false;}
    };
    row.append(restore,button);
    return row;
  }

  // 불러오기 목록 (Result Gallery): v3 슬롯을 세대 순으로 보여주고, 구형 v2가 있으면 보기/정리 항목을 붙인다.
  // 서로 다른 버전이 같은 세대·글자에 저장하면 색인 한 곳에만 남을 수 있다.
  // 본문은 사용자가 선택할 때 읽고, 일반 복원과 동일하게 파일 상태·세대·이미지를 검증한다.
  async function rgListParallelSlots(v3,list,rev){
    const indexed=new Set(RG_V3_SLOTS.map(L=>v3.index.slots[L]?.fileId).filter(Boolean));
    let count=0;
    for(const L of RG_V3_SLOTS){
      const primary=v3.index.slots[L];
      if(!primary||v3.slotStates[L]!=='ok')continue;
      const files=v3.listedFiles?v3.listedFiles.filter(f=>f.name===rgV3SlotName(L)):await listSlotFiles(rgV3SlotName(L));
      for(const f of files){
        if(indexed.has(f.id))continue;
        const stamp=rgDriveFileStamp(f);
        if(!stamp)continue;
        const info=rgFormatSavedAt(f.modifiedTime)+' · '+formatBytes(Number(f.size)||0)+' · 선택 후 내용 검증';
        const label='슬롯 '+L+' 다른 저장본 '+(++count);
        const restore=rgActionButton('📦 '+label,info,async()=>{
          if(await rgReadFileStamp(f.id)!==stamp)throw new Error('파일이 변경됐어. 목록을 다시 열어줘.');
          setStatus('다른 저장본을 확인하는 중…','loading');
          const r=await rgStreamMainSlots(f.id,{v3:true}),h=r.header;
          if(h?.kind!=='result-gallery-drive-v3-slot'||h.version!==3||h.appFile!==rgV3SlotName(L)||
             h.letter!==L||!rgIsValidV3Gen(h.generation)||h.itemCount!==r.slots[0]?.count||await rgReadFileStamp(f.id)!==stamp)
            throw new Error('슬롯 정보를 검증하지 못해 복원을 중단했어.');
          const entry={fileId:f.id,stamp,generation:h.generation,savedAt:h.savedAt,itemCount:h.itemCount,device:h.device,bytes:Number(f.size)||0};
          const detail='슬롯 '+L+' · 세대 '+h.generation+' · '+rgFormatSavedAt(h.savedAt)+' · '+(h.device||'기기 불명')+' · 카드 '+h.itemCount+'개';
          setStatus(detail,'');
          if(!await driveConfirm(detail+'\n현재 색인에 없는 저장본이야. 로컬 데이터를 이 저장본으로 덮어쓸까?'))return;
          await rgRestoreV3Slot(L,entry,{expectedStartRev:rev});
          setStatus('Drive 불러오기 완료.','ok');safeToast('☁️ Drive 불러오기 완료');closeModal();
        });
        list.appendChild(rgExtraSlotRow(v3,L,f,label,restore));
      }
    }
    return count;
  }

  async function rgListSlotsRG(initialRev){
    const listStartRev=typeof initialRev==='string'?initialRev:readCurrentAppRev();
    const list=q('#drive-slot-list');list.innerHTML='';
    setStatus('Drive 백업 색인 확인 중…','loading');
    // 구형 v1/v2와 v3의 모든 동명 사본을 한 번에 조회한다.
    let listing=null;
    try{listing=await listDriveFilesByName(rgV3Base()+'_drive',true);}
    catch(e){if(rgIsTransientOrAuthError(e))throw e;}
    const v2File=listing?listing.find(f=>f.name===rgMainFileName()):await findDriveFileByName(rgMainFileName());
    let v3=null,v3Error=null;
    try{v3=await rgV3Load(false,listing);}catch(e){v3Error=e;}
    const hasOrphanOrBroken=!!(v3&&RG_V3_SLOTS.some(L=>v3.slotStates[L]==='orphan'||v3.slotStates[L]==='broken'));
    if(!v3Error&&!v3.index&&!hasOrphanOrBroken&&!v2File)return false;
    let statusMsg='';
    if(v3Error){
      statusMsg=((v3Error&&v3Error.message)||String(v3Error))+'\n아래 "색인 재구성"으로 슬롯 파일에서 색인을 다시 만들 수 있어.';
      }else if(!v3.index&&hasOrphanOrBroken){
      statusMsg='Drive 백업 색인은 없지만 슬롯 파일이 발견됐어.\n아래 "색인 재구성"으로 슬롯 파일에서 색인을 복구할 수 있어.';
    }else if(v3.index){
      const filled=RG_V3_SLOTS.filter(L=>v3.index.slots[L]).sort((a,b)=>Number(v3.index.slots[b].generation)-Number(v3.index.slots[a].generation));
      const rec=rgV3LatestValid(v3);
      filled.forEach((L,k)=>{
        const e=v3.index.slots[L],ok=v3.slotStates[L]==='ok';
        const older=filled[k+1]?v3.index.slots[filled[k+1]]:null;
        let warn='';
        if(older&&Number(older.itemCount)>0&&Number(e.itemCount)<Number(older.itemCount)*0.9)warn=' · ⚠ 이전 세대보다 '+Math.round((1-Number(e.itemCount)/Number(older.itemCount))*100)+'% 적음';
        const title=(rec&&rec.letter===L?'🟢 추천 · ':ok?'📁 ':'⚠ ')+'슬롯 '+L+' · 세대 '+e.generation;
        const info=rgFormatSavedAt(e.savedAt)+' · '+(e.device||'기기 불명')+' · 카드 '+e.itemCount+'개 · '+formatBytes(Number(e.bytes)||0)+' · '+(ok?'정상':'손상(저장 중 중단됨) — 선택 불가')+warn;
        list.appendChild(rgActionButton(title,info,async()=>{
          if(!ok){setStatus('슬롯 '+L+'은 저장 중 중단돼 내용이 온전하지 않을 수 있어. 다른 슬롯을 골라줘.\n이 자리는 다음 저장 때 다시 써.','err');return;}
          if(!await driveConfirm('현재 로컬 데이터를 슬롯 '+L+'(세대 '+e.generation+' · '+rgFormatSavedAt(e.savedAt)+' · 카드 '+e.itemCount+'개)으로 덮어쓸까?'+(warn?'\n\n'+warn.replace(/^ · /,''):'')))return;
          await rgRestoreV3Slot(L,e,{expectedStartRev:listStartRev});
          setStatus('Drive 불러오기 완료. (슬롯 '+L+' · 세대 '+e.generation+')','ok');safeToast('☁️ Drive 불러오기 완료');closeModal();
        }));
      });
      statusMsg='Drive 백업 슬롯 '+filled.length+'개 (v3). 불러올 슬롯을 골라줘. 현재 로컬 데이터는 덮어써져.'+(v3.fromBackup?'\n본 색인을 읽지 못해 예비 색인으로 표시했어. 다음 저장 때 본 색인을 다시 써.':'');
    }
    let tools=list;
    if(v3?.index&&rgV3LatestValid(v3)){
      const more=document.createElement('details'),summary=document.createElement('summary');
      more.className='drive-more-slots';
      tools=document.createElement('div');tools.className='drive-slot-list';
      more.append(summary,tools);list.appendChild(more);
      let count=0;
      try{count=await rgListParallelSlots(v3,tools,listStartRev);}
      catch(e){statusMsg+='\n다른 저장본은 확인하지 못했어: '+(e.message||e);}
      summary.textContent=(count?'다른 저장본 '+count+'개 · ':'')+'구형 백업 및 관리';
      if(hasOrphanOrBroken||v3.fromBackup)more.open=true;
    }
    if(v3?.index&&(hasOrphanOrBroken||v3.fromBackup))statusMsg+='\n⚠ 색인에 반영되지 않았거나 변경된 슬롯(또는 본·예비 색인 불일치)이 있어. 아래 "색인 재구성"을 실행해 색인을 맞춰줘.';
    if(v3Error||v3?.index||hasOrphanOrBroken)tools.appendChild(rgActionButton('🛠 색인 재구성','슬롯 파일을 끝까지 읽어 색인 2개를 다시 만들어. 슬롯과 이미지는 바꾸지 않아.',()=>withDriveSaveLock(rgV3RebuildIndex)));
    if(v2File){
      tools.appendChild(rgActionButton('📦 구형 백업(v2) 보기',formatBytes(Number(v2File.size)||0)+' · 목록을 읽는 데 시간이 조금 걸려',()=>rgListV2SlotsStreaming(v2File,listStartRev)));
      if(v3?.index&&rgV3MaxGeneration(v3)>=2&&rgV3LatestValid(v3))tools.appendChild(rgActionButton('🧹 구형 백업(v2) 정리','v3 저장이 2번 이상 성공했어. v2 메인 파일 1개만 삭제해 (이미지 파일은 유지)',()=>rgDeleteV2(v2File)));
      if(!statusMsg)statusMsg='v3 백업이 아직 없어. 구형 백업(v2)만 있어.';
    }
    try{
      const v1File=listing?listing.find(f=>f.name===appFileName()):await findDriveFile();
      if(v1File&&v1File.id!==v2File?.id){
        tools.appendChild(rgActionButton('📦 구형 백업(v1 단일 파일) 보기',formatBytes(Number(v1File.size)||0)+' · 분리 저장 이전 백업',()=>renderSingleFileSlots(v1File,'구형 v1',listStartRev)));
      }
    }catch(_){}
    setStatus(statusMsg,v3Error?'err':'');
    return true;
  }
  // 빈 대표 이미지 복구용: 슬롯들을 흘려 읽어 필요한 카드 ID만 모은다(최신 v3 → 구형 v2 순).
  async function rgCollectSlotItemsForIds(ids){
    const want=new Set(ids),slots=[];
    let v3=null;try{v3=await rgV3Load();}catch(_){v3=null;}
    if(v3?.index){
      const order=RG_V3_SLOTS.filter(L=>v3.slotStates[L]==='ok').sort((a,b)=>Number(v3.index.slots[b].generation)-Number(v3.index.slots[a].generation));
      for(const L of order){
        const e=v3.index.slots[L],items=[],total=Number(e.bytes)||0;
        await rgStreamMainSlots(e.fileId,{v3:true,onItem:async it=>{if(it&&want.has(it.id))items.push(it);},
          onProgress:read=>setStatus('빈 대표 이미지 찾는 중 · 슬롯 '+L+' '+rgMb(read)+(total?' / '+rgMb(total):''),'loading')});
        slots.push({label:L+'(세대 '+e.generation+')',items});
      }
    }
    const v2=await findDriveFileByName(rgMainFileName());
    if(v2){
      const bySlot=[],total=Number(v2.size)||0;
      const r=await rgStreamMainSlots(v2.id,{onItem:async(it,si)=>{if(it&&want.has(it.id))(bySlot[si]||(bySlot[si]=[])).push(it);},
        onProgress:read=>setStatus('빈 대표 이미지 찾는 중 · 구형 v2 '+rgMb(read)+(total?' / '+rgMb(total):''),'loading')});
      for(let i=0;i<r.slots.length;i++)slots.push({label:'v2-'+(i+1),items:bySlot[i]||[]});
    }
    if(!slots.length)throw new Error('Drive 백업을 찾지 못했어.');
    return {slots};
  }

  // Result Gallery 전용 진단: 기존 메인 읽기에 성공하면 기존과 동일. 실패했을 때만 파일 크기·받은 바이트·앞뒤 일부를 기록하고 원래 오류를 그대로 던진다.
  // 재조회는 바이트 수만 세고 앞뒤 80바이트만 보관하므로 파일 전체를 메모리에 올리지 않는다.
  async function rgReadMainWithDiag(fileId){
    try{return await readDriveFile(fileId);}
    catch(err){
      const info={at:new Date().toISOString(),fileId,error:String((err&&err.message)||err)};
      try{
        const params=new URLSearchParams({fields:'id,size,md5Checksum,modifiedTime,version'});
        const m=await (await driveFetch(DRIVE_API+'/'+encodeURIComponent(fileId)+'?'+params.toString())).json();
        info.driveSize=m.size??null;info.modifiedTime=m.modifiedTime||'';info.version=m.version||'';
      }catch(e){info.metaError=String((e&&e.message)||e);}
      try{
        const res=await driveFetch(`${DRIVE_API}/${fileId}?alt=media`);
        let n=0,head=null,tail=new Uint8Array(0);
        if(res.body&&typeof res.body.getReader==='function'){
          const reader=res.body.getReader();
          for(;;){
            const {done,value}=await reader.read();
            if(done)break;
            if(!head)head=value.slice(0,80);
            n+=value.length;
            if(value.length>=80)tail=value.slice(-80);
            else{const c=new Uint8Array(tail.length+value.length);c.set(tail);c.set(value,tail.length);tail=c.slice(-80);}
          }
        }else{
          const all=new Uint8Array(await res.arrayBuffer());n=all.length;head=all.slice(0,80);tail=all.slice(-80);
        }
        const dec=new TextDecoder('utf-8',{fatal:false});
        info.receivedBytes=n;info.head=head?dec.decode(head):'';info.tail=dec.decode(tail);
      }catch(e){info.rereadError=String((e&&e.message)||e);}
      try{if(typeof localStorage!=='undefined')localStorage.setItem('rg_drive_main_read_fail_v1',JSON.stringify(info));}catch(_){}
      throw err;
    }
  }
  function rgDiagnoseImages(items){
    const hasRaw=v=>v!=null&&v!==''&&!(typeof v==='string'&&!v.trim());
    const isData=typeof rgIsDataUrl==='function'?rgIsDataUrl:v=>{if(typeof v!=='string')return false;let i=v.indexOf(','),n=0,p=0;if(i<13||!/^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[a-z0-9.+-]+=[^;,]+)*;base64$/i.test(v.slice(0,i)))return false;while(++i<v.length){const c=v.charCodeAt(i);if(c===32||c===9||c===10||c===13)continue;n++;if(c===61){if(++p>2)return false}else if(p||!(c>=65&&c<=90||c>=97&&c<=122||c>=48&&c<=57||c===43||c===47))return false}return n>=4&&n%4===0};
    const hex64=v=>typeof v==='string'&&/^[a-fA-F0-9]{64}$/.test(v)?v.toLowerCase():'';
    const hasConflict=typeof rgHasImageConflict==='function'?rgHasImageConflict:img=>{
      if(!img)return false;
      const tk=hex64(img.thumbKey),rh=hex64(img.rgThumbHash);
      return !!(img.rgHashConflict||(img.thumbStripped!==undefined&&typeof img.thumbStripped!=='boolean')||(img.thumb!=null&&img.thumb!==''&&!isData(img.thumb))||(hasRaw(img.thumbKey)&&!tk)||(hasRaw(img.rgThumbHash)&&!rh)||(tk&&rh&&tk!==rh));
    };
    const issues=[];let totalImages=0,presentWithFlag=0,emptyWithoutFlag=0;
    (items||[]).forEach((card,index)=>{
      const missing=[];
      function inspect(img,position){
        totalImages++;
        if(hasConflict(img)){missing.push({position,id:String(img.id||''),fileName:String(img.fileName||img.title||'')});return;}
        if(rgImgPresent(img)){if(img.thumbStripped===true)presentWithFlag++;return;}
        // thumbKey가 선언돼 있는데 저장소 캐시에서 제거(손상/누락)된 경우는 이미지가 원래 없던 카드가 아니라 손상·누락으로 차단한다.
        if(rgDeclaredThumbKey(img)||hex64(img.rgThumbHash)){missing.push({position,id:String(img.id||''),fileName:String(img.fileName||img.title||'')});return;}
        if(!(img.thumbStripped===true)){emptyWithoutFlag++;return;}
        missing.push({position,id:String(img.id||''),fileName:String(img.fileName||img.title||'')});
      }
      inspect(card,'대표 이미지');
      (card.subs||[]).forEach((sub,i)=>inspect(sub,'추가 이미지 '+(i+1)));
      if(missing.length)issues.push({index:index+1,id:String(card.id||''),title:String(card.title||card.fileName||'제목 없음'),missing});
    });
    const missingCount=issues.reduce((n,x)=>n+x.missing.length,0);
    const lines=['Result Gallery 저장 문제 진단',
      '검사 카드 '+(items||[]).length+'개 · 이미지 자리 '+totalImages+'개',
      '저장 차단: '+issues.length+'카드 / '+missingCount+'이미지',
      '이미지는 있고 제외 표시만 남은 항목: '+presentWithFlag+'개 (저장 차단 안 함)',
      '이미지와 제외 표시가 모두 없는 항목: '+emptyWithoutFlag+'개 (현재 보호 조건으로 차단 안 함)',
      '', '이 검사는 메모리의 이미지 유무, 제외 표시, 인라인 형식과 해시 충돌을 확인합니다.',
      'Drive에 이미지가 남아 있는지, 왜 비었는지, 이미지 파일 내용이 정상인지는 아직 확인하지 않았습니다.',
      '진단 자체는 로컬 데이터와 Drive를 변경하지 않으며 해시를 계산하지 않습니다.', ''];
    try{
      const stage=typeof localStorage!=='undefined'?JSON.parse(localStorage.getItem('rg_drive_last_stage_v1')||'null'):null;
      if(stage?.phase)lines.push('마지막 저장 단계 기록: '+stage.phase+' ('+(stage.done??'?')+'/'+(stage.total??'?')+') · '+stage.at,'이 기록은 중단 위치를 찾기 위한 정보이며 저장 성공을 보장하지 않습니다.','');
    }catch(_){}
    try{lines.push(...rgDriveHistoryLines());}catch(_){}
    try{if(typeof window!=='undefined'&&typeof window.rgGistHistoryLinesForDiag==='function')lines.push(...window.rgGistHistoryLinesForDiag());}catch(_){}
    for(const issue of issues){
      lines.push('카드: '+issue.title,'카드 ID: '+issue.id+' / 전체 데이터 순번: '+issue.index);
      for(const img of issue.missing)lines.push('  - '+img.position+' | 이미지 ID: '+img.id+' | 파일명: '+(img.fileName||'(없음)'));
      lines.push('');
    }
    lines.push(issues.length?'위 목록을 확인하기 전에는 전체 복원이나 카드 삭제를 하지 마세요. 진단 내용을 전달하면 필요한 항목만 복구할 방법을 판단할 수 있습니다.':'현재 보호 조건에 해당하는 항목은 없습니다. Drive 저장 중 발생할 수 있는 다른 오류까지 검사한 결과는 아닙니다.');
    return {issues,missingCount,text:lines.join('\n')};
  }

  async function rgReadRecentElectronDiagnostics(){
    const heading='최근 Electron / Gist 기록 (최대 100건 · 시간은 UTC)';
    let timer;
    try{
      if(typeof location==='undefined'||location.origin!=='http://127.0.0.1:37642')throw new Error('unavailable');
      const controller=new AbortController();
      timer=setTimeout(()=>controller.abort(),2500);
      const res=await fetch('/__memo_diagnostics',{headers:{'X-Memo-Diagnostics':'1'},cache:'no-store',signal:controller.signal});
      if(!res.ok)throw new Error('unavailable');
      const data=await res.json();
      if(data.version!==1||!Array.isArray(data.records)||data.unavailable)throw new Error('unavailable');
      const lines=[heading];
      if(data.partial)lines.push('일부 로그를 읽지 못했습니다. 읽을 수 있는 기록만 표시합니다.');
      if(!data.records.length)lines.push('표시할 기록이 없습니다. 기록 없음이 오류 없음을 보장하지는 않습니다.');
      else{
        lines.push('renderer.gone: 화면 프로세스 종료 · oom: 메모리 부족 · crashed: 충돌',
          'renderer.unresponsive: 응답 없음 · child.gone / GPU: GPU 프로세스 종료',
          'gist: 요청 단계·성공·실패 기록 (기존에 기록된 내용만 표시)');
        for(const record of data.records.slice(-100))lines.push(JSON.stringify(record));
      }
      return lines.join('\n');
    }catch(_){
      return heading+'\n로그를 읽지 못했습니다. Electron 앱을 완전히 종료한 뒤 다시 실행해 주세요.\n계속 안 되면 %APPDATA%\\memo-hub\\diagnostics 폴더의 로그를 확인해 주세요.\n위 이미지 진단 결과는 그대로 유효합니다.';
    }finally{clearTimeout(timer);}
  }

  function rgShowImageDiagnosis(report,includeLogs=false){
    if(typeof document==='undefined')return;
    const host=document.getElementById('drive-sync-status');if(!host)return;
    let panel=document.getElementById('rg-drive-diagnosis');
    if(!panel){
      panel=document.createElement('div');panel.id='rg-drive-diagnosis';
      host.insertAdjacentElement('afterend',panel);
    }
    panel.replaceChildren();
    const note=document.createElement('p');note.textContent='저장 문제 진단 — 아래 내용을 선택해 복사하거나 TXT로 저장할 수 있어.';
    const area=document.createElement('textarea');area.readOnly=true;area.value=report.text;
    area.setAttribute('aria-label','저장 문제 진단 결과');
    area.style.cssText='width:100%;height:240px;box-sizing:border-box;font-size:12px;white-space:pre;';
    const select=document.createElement('button');select.type='button';select.textContent='전체 선택';
    select.onclick=()=>{area.focus();area.select();};
    const download=document.createElement('button');download.type='button';download.textContent='진단 TXT 저장';
    download.onclick=()=>{
      const url=URL.createObjectURL(new Blob(['\uFEFF'+report.text],{type:'text/plain;charset=utf-8'}));
      const a=document.createElement('a');a.href=url;a.download='result_gallery_drive_diagnosis.txt';
      panel.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
    };
    const actions=document.createElement('div');actions.className='drive-sync-actions';
    select.className=download.className='drive-sub';actions.append(select,download);
    panel.append(note,area,actions);
    if(includeLogs){
      const baseText=report.text;
      area.value=baseText+'\n\n최근 Electron / Gist 기록을 읽는 중…';
      select.disabled=download.disabled=true;
      rgReadRecentElectronDiagnostics().then(logText=>{
        // An upload or another diagnosis may have replaced this panel while reading.
        if(!panel.contains(area))return;
        report.text=baseText+'\n\n'+logText;
        area.value=report.text;
        select.disabled=download.disabled=false;
      });
    }
  }
  function rgCheckImagesBeforeSave(items){
    const report=rgDiagnoseImages(items);
    if(report.issues.length)throw new Error('이미지 누락, 인라인 형식 오류 또는 해시 충돌이 있는 '+report.issues.length+'카드 / '+report.missingCount+'이미지가 있어. 저장 문제 진단 버튼을 눌러 카드 이름과 이미지 위치를 확인해줘.');
    return report;
  }

  let rgDriveRecovering=false;
  function rgRecoveryCommitShield(){
    if(typeof document==='undefined')return ()=>{};
    const shield=document.createElement('div');
    shield.style.cssText='position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.65);color:white;display:grid;place-items:center;font:16px sans-serif;';
    shield.textContent='복구한 이미지를 로컬에 저장 중… 잠시 기다려줘.';
    const block=e=>{e.preventDefault();e.stopImmediatePropagation();};
    document.body.appendChild(shield);document.addEventListener('keydown',block,true);
    return ()=>{shield.remove();document.removeEventListener('keydown',block,true);};
  }
  function rgSameOriginal(a,b){
    const hex64=v=>typeof v==='string'&&/^[a-fA-F0-9]{64}$/.test(v)?v.toLowerCase():'';
    const hasRaw=v=>v!=null&&v!==''&&!(typeof v==='string'&&!v.trim());
    if((hasRaw(a?.thumbKey)&&!hex64(a.thumbKey))||(hasRaw(a?.rgThumbHash)&&!hex64(a.rgThumbHash))||(hasRaw(b?.thumbKey)&&!hex64(b.thumbKey))||(hasRaw(b?.rgThumbHash)&&!hex64(b.rgThumbHash)))return false;
    const ah=[...new Set([a.thumbKey,a.rgThumbHash].map(hex64).filter(Boolean))];
    const bh=[...new Set([b.thumbKey,b.rgThumbHash].map(hex64).filter(Boolean))];
    if(ah.length>1||bh.length>1)return false;
    if(ah.length===1&&bh.length===1&&ah[0]!==bh[0])return false;
    const isSha=h=>typeof h==='string'&&h.startsWith('sha256:');
    if(a?.rgHashConflict||b?.rgHashConflict)return isSha(a?.fileHash)&&isSha(b?.fileHash)&&a.fileHash===b.fileHash&&!!hex64(a.fileHash.slice(7));
    if(a.fileHash&&b.fileHash){
      if(isSha(a.fileHash)&&isSha(b.fileHash))return a.fileHash===b.fileHash;
      if(!isSha(a.fileHash)&&!isSha(b.fileHash)&&a.fileHash!==b.fileHash)return false;
    }
    return !!a.fileName&&a.fileName===b.fileName&&Number.isFinite(a.size)&&a.size>0&&a.size===b.size;
  }
  // Legacy length signatures cannot prove image identity. Require a visible, explicit choice.
  function rgChooseLegacyHeads(candidates){
    if(typeof document==='undefined')return Promise.resolve([]);
    return new Promise(resolve=>{
      const overlay=document.createElement('div');
      overlay.id='rg-legacy-head-preview';
      overlay.style.cssText='position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.7);display:grid;place-items:center;padding:16px;';
      const box=document.createElement('div');
      box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');box.setAttribute('aria-label','구형 백업 대표 이미지 선택');
      box.style.cssText='background:#fff;color:#222;border-radius:12px;padding:20px;width:min(720px,100%);max-height:85vh;overflow:auto;box-sizing:border-box;';
      const heading=document.createElement('h3');heading.textContent='구형 백업에서 찾은 대표 이미지';
      const note=document.createElement('p');
      note.textContent='카드 ID와 원본 정보는 일치하지만, 구형 백업에는 이미지 내용 검증용 해시가 없어 원래 대표 이미지인지 자동으로 확정할 수 없어. 아래에서 선택한 후보만 현재 빈 대표 자리에 채울게. 다른 이미지·메모와 Drive 백업은 그대로 유지돼.';
      box.append(heading,note);
      const choices=[];
      const apply=document.createElement('button');apply.type='button';apply.textContent='선택한 후보로 빈 대표 복구';apply.disabled=true;
      const update=()=>{apply.disabled=!choices.some(x=>x.check.checked&&!x.check.disabled);};
      for(const candidate of candidates){
        const row=document.createElement('div');row.style.cssText='border:1px solid #ccc;border-radius:8px;padding:12px;margin:12px 0;';
        const name=document.createElement('p');name.textContent=(candidate.target.title||candidate.identity.fileName||candidate.identity.id)+' · 슬롯 '+candidate.slot;
        const id=document.createElement('small');id.textContent='카드 ID: '+candidate.identity.id;
        const img=document.createElement('img');img.alt='백업의 대표 이미지 후보';img.style.cssText='display:block;max-width:100%;height:240px;object-fit:contain;margin:10px auto;';
        const status=document.createElement('p');status.textContent='미리보기 불러오는 중…';
        const label=document.createElement('label');const check=document.createElement('input');check.type='checkbox';check.disabled=true;check.checked=false;
        const text=document.createElement('span');text.textContent=' 이 후보를 빈 대표 이미지로 사용';label.append(check,text);
        choices.push({candidate,check});check.onchange=update;
        img.onload=()=>{if(img.naturalWidth>0){check.disabled=false;status.textContent='원본 일치는 자동 검증되지 않았어. 사용하려면 직접 선택해줘.';}else img.onerror();update();};
        img.onerror=()=>{check.disabled=true;check.checked=false;status.textContent='이미지를 표시할 수 없어 이 후보는 복구할 수 없어.';update();};
        img.src=candidate.thumb;
        row.append(name,id,img,status,label);box.appendChild(row);
      }
      const cancel=document.createElement('button');cancel.type='button';cancel.textContent='취소 — 구형 후보 적용 안 함';
      const actions=document.createElement('div');actions.style.cssText='display:flex;gap:12px;flex-wrap:wrap;margin-top:16px;';actions.append(apply,cancel);box.appendChild(actions);
      const oldFocus=document.activeElement;
      const finish=selected=>{document.removeEventListener('keydown',onKey,true);overlay.remove();if(oldFocus?.isConnected)oldFocus.focus();resolve(selected);};
      const onKey=e=>{
        e.stopImmediatePropagation();
        if(e.key==='Escape'){e.preventDefault();finish([]);}
        else if(e.key==='Tab'){
          const enabled=[...box.querySelectorAll('button,input')].filter(x=>!x.disabled);
          const at=enabled.indexOf(document.activeElement);
          if(at<0||(!e.shiftKey&&at===enabled.length-1)||(e.shiftKey&&at===0)){
            e.preventDefault();enabled[e.shiftKey?enabled.length-1:0]?.focus();
          }
        }
      };
      apply.onclick=()=>{const selected=choices.filter(x=>x.check.checked&&!x.check.disabled).map(x=>x.candidate);if(selected.length)finish(selected);};
      cancel.onclick=()=>finish([]);
      overlay.appendChild(box);document.body.appendChild(overlay);document.addEventListener('keydown',onKey,true);cancel.focus();
    });
  }

  async function rgRecoverMissingHeads(){
    if(rgDriveRecovering||rgDriveUploading||rgDriveRestoring){setStatus('진행 중인 저장/복구가 끝난 뒤 다시 눌러줘.','loading');return;}
    if(typeof idbReplaceItems!=='function'||typeof saveResultGalleryToIndexedDBNow!=='function'){
      setStatus('현재 HTML에서 안전한 로컬 저장 기능을 찾지 못했어. 데이터를 변경하지 않았어.','err');return;
    }
    const isData=typeof rgIsDataUrl==='function'?rgIsDataUrl:v=>{if(typeof v!=='string')return false;let i=v.indexOf(','),n=0,p=0;if(i<13||!/^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[a-z0-9.+-]+=[^;,]+)*;base64$/i.test(v.slice(0,i)))return false;while(++i<v.length){const c=v.charCodeAt(i);if(c===32||c===9||c===10||c===13)continue;n++;if(c===61){if(++p>2)return false}else if(p||!(c>=65&&c<=90||c>=97&&c<=122||c>=48&&c<=57||c===43||c===47))return false}return n>=4&&n%4===0};
    const targets=(state.items||[]).filter(it=>it&&(it.thumb==null||it.thumb==='')&&it.thumbStripped);
    if(!targets.length){setStatus('복구할 빈 대표 이미지가 없어.','ok');return;}
    rgDriveRecovering=true;
    try{window.rgDriveSaveBusy=true;}catch(_){}
    let committed=false,releaseShield=()=>{};
    const log=[];
    try{
      setStatus('기존 Drive 백업에서 빈 대표 이미지 '+targets.length+'장 확인 중…','loading');
      const main=await rgCollectSlotItemsForIds(targets.map(t=>t.id));
      const found=new Map(),legacyCandidates=new Map();
      for(const target of targets){
        const reasons=[];
        const identity={id:target.id,fileHash:target.fileHash,fileName:target.fileName,size:target.size,rgThumbHash:target.rgThumbHash,thumbKey:target.thumbKey,rgHashConflict:!!target.rgHashConflict};
        const hex64=v=>typeof v==='string'&&/^[a-fA-F0-9]{64}$/.test(v)?v.toLowerCase():'';
        const hasRaw=v=>v!=null&&v!==''&&!(typeof v==='string'&&!v.trim());
        const isSha=h=>typeof h==='string'&&/^sha256:[a-fA-F0-9]{64}$/.test(h);
        if((hasRaw(identity.thumbKey)&&!hex64(identity.thumbKey))||(hasRaw(identity.rgThumbHash)&&!hex64(identity.rgThumbHash))){log.push((target.title||target.id)+': 로컬 이미지 해시 형식 오류로 복구를 건너뜀');continue;}
        if(identity.rgHashConflict&&!isSha(identity.fileHash)){log.push((target.title||target.id)+': 해시 충돌 보류 카드에 원본 SHA-256이 없어 복구를 건너뜀');continue;}
        const expectedHashes=[...new Set([identity.rgThumbHash,identity.thumbKey].map(hex64).filter(Boolean))];
        if(expectedHashes.length>1){log.push((target.title||target.id)+': 로컬 대표 이미지 해시(thumbKey/rgThumbHash)가 서로 모순돼 복구를 건너뜀');continue;}
        if(!target.id||(state.items||[]).filter(it=>it.id===target.id).length!==1){log.push((target.title||target.id)+': 카드 ID 중복/누락으로 건너뜀');continue;}
        for(let i=0;i<main.slots.length;i++){
          const matches=main.slots[i].items.filter(it=>it.id===target.id);
          if(matches.length!==1){reasons.push('슬롯 '+main.slots[i].label+': 일치하는 카드 없음 또는 ID 중복');continue;}
          const src=matches[0];
          const combinedExpected=[...new Set([...expectedHashes,src.rgThumbHash,src.thumbKey].map(hex64).filter(Boolean))];
          if(combinedExpected.length>1){reasons.push('슬롯 '+main.slots[i].label+': 로컬·원격 대표 이미지 해시 선언 불일치');continue;}
          if(!rgSameOriginal(identity,src)){reasons.push('슬롯 '+main.slots[i].label+': 대표 원본 정보 불일치');continue;}
          if(!src.imageFileId){reasons.push('슬롯 '+main.slots[i].label+': 이미지 파일 참조 없음');continue;}
          setStatus('대표 이미지 확인 '+(found.size+1)+' / '+targets.length+' · 슬롯 '+main.slots[i].label+'\n'+(target.title||target.fileName||target.id),'loading');
          try{
            const data=await readDriveFile(src.imageFileId);
            if(data?.kind!=='result-gallery-item-images'||data.itemId!==target.id)throw new Error('이미지 파일의 카드 ID/형식 불일치');
            if(!isData(data.thumb))throw new Error('파일에 대표 이미지 내용이 없음');
            if(String(src.imageSig||'').startsWith('sha256:')){
              if(await rgStrongImageSig(data)!==src.imageSig)throw new Error('백업 이미지 내용 검증 실패');
            }else if(identity.rgHashConflict){
              reasons.push('슬롯 '+main.slots[i].label+': 해시 충돌 보류 카드는 SHA-256 검증 없는 구형 백업으로 복구할 수 없음');continue;
            }else if(!combinedExpected.length){
              if(!isData(data.thumb))throw new Error('미리보기를 지원하지 않는 이미지 형식');
              if(!legacyCandidates.has(target))legacyCandidates.set(target,{target,thumb:data.thumb,identity,slot:main.slots[i].label});
              reasons.push('슬롯 '+main.slots[i].label+': 구형 백업이라 이미지 내용 검증 정보가 부족함 — 미리보기 후보');
              continue;
            }
            // A known original thumbnail hash is an additional identity check.
            if(combinedExpected.length){
              const actual=hex64(await rgSha256(data.thumb));
              if(combinedExpected.some(h=>h!==actual))throw new Error('대표 이미지 해시와 불일치');
            }
            found.set(target,{thumb:data.thumb,identity});
            log.push((target.title||target.fileName||target.id)+': 슬롯 '+main.slots[i].label+'에서 대표 이미지 검증 완료');
            break;
          }catch(e){reasons.push('슬롯 '+main.slots[i].label+': '+(e.message||e));}
        }
        if(!found.has(target))log.push((target.title||target.fileName||target.id)+(legacyCandidates.has(target)?': 구형 후보 발견 — ':': 복구 못 함 — ')+reasons.join(' / '));
      }
      const isTargetStillEligible=(it,id)=>!!(it&&Array.isArray(state.items)&&state.items.includes(it)&&(it.thumb==null||it.thumb==='')&&it.thumbStripped&&it.id===id.id&&it.thumbKey===id.thumbKey&&it.rgThumbHash===id.rgThumbHash&&!!it.rgHashConflict===!!id.rgHashConflict&&rgSameOriginal(it,id));
      const keep=(it,id)=>{if(isTargetStillEligible(it,id))return true;log.push((it.title||id.id)+': 조회 중 카드가 변경되어 적용 안 함');return false;};
      const prune=()=>{for(const [it,hit] of found)if(!keep(it,hit.identity))found.delete(it);};
      const preview=[...legacyCandidates.values()].filter(c=>!found.has(c.target)&&keep(c.target,c.identity));
      if(preview.length){
        setStatus('구형 백업 후보 '+preview.length+'장. 미리보기에서 사용할 이미지를 선택해줘.','loading');
        const selected=await rgChooseLegacyHeads(preview);
        for(const candidate of preview){
          if(selected.includes(candidate)){
            found.set(candidate.target,{thumb:candidate.thumb,identity:candidate.identity});
            log.push((candidate.target.title||candidate.identity.id)+': 슬롯 '+candidate.slot+' 후보를 사용자 선택으로 복구 요청 (원본 일치 자동 검증 안 됨)');
          }else log.push((candidate.target.title||candidate.identity.id)+': 구형 후보를 선택하지 않아 적용 안 함');
        }
      }
      prune();
      if(found.size){
        releaseShield=rgRecoveryCommitShield();
        setStatus('복구 대상 대표 이미지 '+found.size+'장 로컬 저장 중…','loading');
        // Flush older queued writes before committing replacement copies.
        if(typeof savePromise!=='undefined')await savePromise;
        prune();
      }
      if(found.size){
        await saveResultGalleryToIndexedDBNow();
        let filled=0;
        const next=state.items.map(it=>{
          const hit=found.get(it);
          if(!hit)return it;
          if(!isTargetStillEligible(it,hit.identity)){
            log.push((it.title||it.id)+': 조회 중 카드가 변경되어 적용 안 함');return it;
          }
          filled++;
          const nextIt={...it,thumb:hit.thumb,thumbStripped:false};
          if(it.rgHashConflict){delete nextIt.rgHashConflict;delete nextIt.thumbKey;delete nextIt.rgThumbHash;delete nextIt.rgThumbHashVersion;}
          return nextIt;
        });
        if(filled){
          await idbReplaceItems(next);
          state.items=next;committed=true;
          try{if(typeof render==='function')render();}catch(e){log.push('이미지는 저장됐지만 화면 갱신 실패: '+(e.message||e));}
          log.unshift('대표 이미지 '+filled+'장 복구 및 로컬 저장 완료.');
        }
      }
      const report=rgDiagnoseImages(state.items||[]);
      report.text='부분 복구 결과\n'+log.join('\n')+'\n\n'+report.text;
      setStatus(log.join('\n')+'\n남은 저장 차단: '+report.issues.length+'카드 / '+report.missingCount+'이미지\n'+(report.issues.length?'복구하지 못한 항목은 아래 결과를 전달해줘.':'이제 Drive에 저장을 눌러줘.')+'\nDrive 백업은 변경하지 않았어.',report.issues.length?'err':'ok');
    }catch(e){
      setStatus((committed?'복구 저장 이후 오류: ':'부분 복구를 완료하지 못했어: ')+(e.message||e)+'\nDrive 백업과 기존 이미지 파일은 변경하지 않았어.','err');
    }finally{
      releaseShield();rgDriveRecovering=false;
      try{window.rgDriveSaveBusy=false;if(typeof window.onResultGalleryDriveSaveEnd==='function')window.onResultGalleryDriveSaveEnd();}catch(_){}
    }
  }

  function rgJsonEqual(a,b){
    if(a===b)return true;
    if(a===null||b===null||typeof a!=='object'||typeof b!=='object')return false;
    if(Array.isArray(a)!==Array.isArray(b))return false;
    if(Array.isArray(a)&&a.length!==b.length)return false;
    const ak=Object.keys(a).filter(k=>a[k]!==undefined),bk=Object.keys(b).filter(k=>b[k]!==undefined);
    if(ak.length!==bk.length)return false;
    return ak.every(k=>Object.prototype.hasOwnProperty.call(b,k)&&rgJsonEqual(a[k],b[k]));
  }
  // Result Gallery 전용: 저장한 메인 파일을 객체로 파싱하지 않고, 올린 Blob과 바이트 단위로 스트리밍 비교한다.
  // 전체 메인을 한 번 더 객체로 만들지 않아 검증 단계의 메모리 사용을 줄인다.
  async function rgVerifyMainBlob(fileId,blob,fresh=false){
    const res=await driveFetch(`${DRIVE_API}/${fileId}?alt=media`,fresh?{cache:'no-store'}:undefined);
    const total=blob.size;
    if(!res.body||typeof res.body.getReader!=='function'){
      const got=new Uint8Array(await res.arrayBuffer());
      if(got.length!==total)return false;
      const want=new Uint8Array(await blob.arrayBuffer());
      for(let i=0;i<total;i++)if(got[i]!==want[i])return false;
      return true;
    }
    const reader=res.body.getReader();
    const WINDOW=4*1024*1024;
    let offset=0,want=null,wantStart=0;
    try{
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        let i=0;
        while(i<value.length){
          if(offset>=total)return false;
          if(!want||offset>=wantStart+want.length){
            wantStart=offset;
            want=new Uint8Array(await blob.slice(offset,Math.min(total,offset+WINDOW)).arrayBuffer());
          }
          const n=Math.min(value.length-i,wantStart+want.length-offset);
          const w=offset-wantStart;
          for(let k=0;k<n;k++)if(value[i+k]!==want[w+k])return false;
          i+=n;offset+=n;
        }
      }
      return offset===total;
    }finally{
      try{reader.cancel().catch(()=>{});}catch(_){}
    }
  }
  async function rgMainBlob(payload){
    // Serialize at most one card at a time. Blob parts hold encoded bytes, not a whole JSON string.
    const parts=[],header={...payload};delete header.slots;
    const headerJson=JSON.stringify(header);
    parts.push(new Blob([headerJson.slice(0,-1)+(headerJson==='{}'?'':',')+'"slots":[']));
    for(let si=0;si<payload.slots.length;si++){
      const slot=payload.slots[si],meta={...slot};delete meta.items;
      const json=JSON.stringify(meta);
      parts.push(new Blob([(si?',':'')+json.slice(0,-1)+(json==='{}'?'':',')+'"items":[']));
      for(let i=0;i<slot.items.length;i++){
        parts.push(new Blob([(i?',':'')+JSON.stringify(slot.items[i])]));
        if(i%128===0){
          rgRecordSaveStage('메인 본문 구성 · 슬롯 '+(si+1),i,slot.items.length);
          setStatus('메인 백업 구성 · 슬롯 '+(si+1)+' ('+i+'/'+slot.items.length+')','loading');
          await new Promise(resolve=>setTimeout(resolve,0));
        }
      }
      parts.push(new Blob([']}']));
    }
    parts.push(new Blob([']}']));
    return new Blob(parts,{type:'application/json'});
  }
  async function rgWriteMainBlob(fileId,blob,name){
    const metadata=fileId?{}:{name,parents:['appDataFolder'],mimeType:'application/json'};
    const boundary='rg_main_'+Math.random().toString(36).slice(2);
    const body=new Blob(['--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(metadata)+'\r\n--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',blob,'\r\n--'+boundary+'--']);
    const url=DRIVE_UPLOAD+(fileId?'/'+encodeURIComponent(fileId):'')+'?uploadType=multipart&fields=id,name,modifiedTime,version,md5Checksum,size';
    return await (await driveFetch(url,{method:fileId?'PATCH':'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body})).json();
  }

  let rgDriveUploading=false;
  // 진단 기록: 갤러리가 제공하는 통로로 단계와 그 순간의 힙 크기를 남긴다(개수만, 내용 없음). 실패해도 저장에는 영향 없음.
  function rgDriveDiag(event,fields){try{if(typeof window!=='undefined'&&typeof window.rgDriveDiag==='function')window.rgDriveDiag(event,fields||{});}catch(_){}}
  // 쓰기 직후 목록과 파일 응답이 어긋날 때만 재조회한다. 재시도는 GET 전용이다.
  async function rgConfirmSavedIndexes(main,backup,blob){
    let [files,mainOK,backupOK]=await Promise.all([
      rgNetRetry('최종 색인 목록 확인',()=>rgListV3Files(true)),
      rgNetRetry('최종 색인 확인',()=>rgVerifyMainBlob(main.id,blob,true)),
      backup?rgNetRetry('예비 색인 검증',()=>rgVerifyMainBlob(backup.id,blob,true)).catch(()=>false):false
    ]);
    const byName=(list,name)=>list.filter(f=>f.name===name);
    let mains=byName(files,rgV3IndexName()),backups=byName(files,rgV3IndexBackupName());
    const exact=(f,w)=>f?.id===w.id&&!!rgDriveFileStamp(w)&&rgDriveFileStamp(f)===rgDriveFileStamp(w);
    if(!mainOK)throw new Error('본 색인을 다시 읽은 내용이 저장한 내용과 달라. 백업 목록에서 최신 슬롯을 확인해줘.');
    if(exact(mains[0],main)&&(!backupOK||exact(backups[0],backup)))return {mains,backups,backupOK,files};

    // 목록 버전만 올라간 경우도 같은 ID·체크섬·크기, 본문 전체, 읽기 전후 스탬프가 모두 일치해야 한다.
    function problem(list,w){
      const f=list[0];
      if(!f)return '목록에 파일이 보이지 않아.';
      if(f.id!==w.id)return '목록의 최신 파일 ID가 저장한 파일과 달라.';
      if(!rgDriveFileStamp(f)||Number(f.size)!==blob.size)return '목록의 파일 크기나 버전 정보를 확인할 수 없어.';
      if(exact(f,w))return '';
      if(list.length!==1)return '같은 이름의 파일이 여러 개라 최신 버전을 확정할 수 없어.';
      if((w.md5Checksum&&f.md5Checksum!==w.md5Checksum)||(w.size!=null&&String(f.size)!==String(w.size)))return '목록의 체크섬이나 파일 크기가 달라.';
      if(w.version!=null&&(!/^\d+$/.test(w.version)||!/^\d+$/.test(f.version)||BigInt(f.version)<BigInt(w.version)))return '목록에서 저장한 버전을 확인할 수 없어.';
      return '';
    }
    async function confirm(list,w,label){
      const issue=problem(list,w);
      if(issue)return issue;
      const stamp=rgDriveFileStamp(list[0]);
      return await rgNetRetry(label,async()=>{
        if((await rgReadFileStamp(w.id,true))!==stamp)return '파일 버전과 목록이 일치하지 않아.';
        if(!await rgVerifyMainBlob(w.id,blob,true))throw new Error(label+' 중 색인 내용이 달라졌어. 백업 목록을 확인해줘.');
        return (await rgReadFileStamp(w.id,true))===stamp?'':'검증 중에 파일 버전이 바뀌었어.';
      });
    }
    let mainIssue='',backupIssue='',backupFailed=false;
    const delays=[350,1200];
    for(const [attempt,delay] of delays.entries()){
      setStatus('Drive 색인 목록을 다시 확인하는 중… 이미지는 다시 올리지 않아.','loading');
      await new Promise(resolve=>setTimeout(resolve,delay));
      const fresh=await rgNetRetry('최종 색인 목록 재확인',()=>rgListV3Files(true));
      files=fresh;
      mains=byName(fresh,rgV3IndexName());
      backups=byName(fresh,rgV3IndexBackupName());
      mainIssue=problem(mains,main);
      backupIssue=backupOK&&!backupFailed?problem(backups,backup):'';
      if(mainIssue||(backupIssue&&attempt<delays.length-1))continue;
      const [primary,secondary]=await Promise.allSettled([
        confirm(mains,main,'본 색인 재확인'),
        backupOK&&!backupFailed?confirm(backups,backup,'예비 색인 재확인'):''
      ]);
      if(primary.status==='rejected')throw primary.reason;
      mainIssue=primary.value;
      if(secondary.status==='rejected')backupFailed=true;
      backupIssue=secondary.value||'';
      if(!mainIssue&&!backupIssue)break;
    }
    if(mainIssue)throw new Error('본 색인 재확인 실패. '+mainIssue+' 백업 목록에서 최신 슬롯을 확인해줘.');
    return {mains,backups,files,backupOK:backupOK&&!backupIssue&&!backupFailed};
  }

  // 삭제 대상은 검증한 v3 색인 두 개와 네 슬롯 밖의 파일로만 한정한다.
  function rgSlotWindow(index,files,main,backup){
    if(!rgV3ValidIndex(index)||!main?.id||!backup?.id||main.id===backup.id||
       Object.keys(index.slots).length!==RG_V3_SLOTS.length)return null;
    const byId=new Map(files.map(f=>[f.id,f]));
    if(byId.size!==files.length)return null;
    for(const [name,w] of [[rgV3IndexName(),main],[rgV3IndexBackupName(),backup]]){
      const matches=files.filter(f=>f.name===name);
      if(matches.length!==1||matches[0].id!==w.id||!rgDriveFileStamp(w)||rgDriveFileStamp(matches[0])!==rgDriveFileStamp(w))return null;
    }
    const keep=new Set([main.id,backup.id]),gens=new Set();
    let oldest=Infinity;
    for(const L of RG_V3_SLOTS){
      const e=index.slots[L],f=byId.get(e?.fileId);
      if(!e||!f||keep.has(f.id)||gens.has(e.generation)||f.name!==rgV3SlotName(L)||
         !e.stamp||rgDriveFileStamp(f)!==e.stamp||!(Number(f.size)>0)||(e.bytes!=null&&Number(f.size)!==e.bytes))return null;
      keep.add(f.id);gens.add(e.generation);
      oldest=Math.min(oldest,e.generation);
    }
    if(index.slots[index.latest]?.generation!==Math.max(...gens))return null;
    return {keep,oldest,byId};
  }

  // 색인 교체 직전에 관측한 정상 슬롯만 기록한다. 작업이 끊겨도 다음 저장 때 같은 파일인지 확인한다.
  // 이미지는 포함하지 않으며 Drive 형식은 그대로 유지한다. 기록이 없거나 읽지 못하면 삭제를 보류한다.
  const RG_RETIRED_KEY='rg_drive_retired_slots_v1';
  function rgRetiredSlots(){
    const rows=rgLsGet(RG_RETIRED_KEY,[]);
    return Array.isArray(rows)?rows.filter(r=>r&&typeof r.id==='string'&&RG_V3_SLOTS.includes(r.letter)&&
      typeof r.stamp==='string'&&r.stamp&&rgIsValidV3Gen(r.generation)).slice(-32):[];
  }
  function rgRecordOldSlot(v3,L,oldId,stamp){
    const e=v3.index?.slots?.[L];
    if(!e||!oldId||e.fileId!==oldId||v3.slotStates[L]!=='ok'||!stamp||e.stamp!==stamp||
       !rgIsValidV3Gen(e.generation))return null;
    const row={id:oldId,letter:L,stamp,generation:e.generation};
    const pending=rgRetiredSlots().filter(r=>r.id!==oldId);
    rgLsSet(RG_RETIRED_KEY,[...pending.slice(-31),row]);
    return row;
  }

  async function rgPruneOldSlots(index,files,main,backup,previous,commit,before){
    const info=rgSlotWindow(index,files,main,backup);
    if(!info)return 0;
    const initial=new Map((before||[]).map(f=>[f.id,f]));
    const pending=new Map(rgRetiredSlots().map(r=>[r.id,r]));
    if(previous)pending.set(previous.id,previous);
    function eligible(f,view){
      if(!f||view.keep.has(f.id)||!/^[-\w]+$/.test(f.id)||!rgDriveFileStamp(f))return false;
      const L=RG_V3_SLOTS.find(letter=>f.name===rgV3SlotName(letter));
      if(!L)return false;
      const row=pending.get(f.id);
      if(row&&row.letter===L&&row.stamp===rgDriveFileStamp(f)&&row.generation<view.oldest)return true;
      // 과거 기록이 없는 사본은 같은 슬롯의 SHA-256과 크기가 일치할 때만 정리한다.
      const kept=view.byId.get(index.slots[L].fileId);
      const start=initial.get(f.id);
      if(!start||start.name!==f.name||rgDriveFileStamp(start)!==rgDriveFileStamp(f)||start.sha256Checksum!==f.sha256Checksum)return false;
      return /^[a-f0-9]{64}$/i.test(f.sha256Checksum||'')&&f.sha256Checksum===kept.sha256Checksum&&
        String(f.size)===String(kept.size)&&f.md5Checksum===kept.md5Checksum;
    }
    const retired=info.byId.get(previous?.id);
    const extra=files.filter(f=>f!==retired&&eligible(f,info)).slice(0,2);
    const removed=new Set();
    for(const f of [retired,...extra]){
      if(!eligible(f,info))continue;
      try{
        const signal=typeof AbortSignal!=='undefined'&&AbortSignal.timeout?AbortSignal.timeout(6000):undefined;
        if(commit)await commit.verify();
        if(f!==retired){
          // 다른 저장본은 삭제 바로 전에도 두 색인과 네 슬롯, 후보의 이름·ID·스탬프를 다시 확인한다.
          const fresh=rgSlotWindow(index,await rgListV3Files(true,signal),main,backup);
          const again=fresh?.byId.get(f.id);
          if(!again||again.name!==f.name||rgDriveFileStamp(again)!==rgDriveFileStamp(f)||!eligible(again,fresh))break;
        }
        if(await rgReadFileStamp(f.id,true,signal)!==rgDriveFileStamp(f))continue;
        await driveFetch(DRIVE_API+'/'+encodeURIComponent(f.id),{method:'DELETE',signal});
        removed.add(f.id);
      }catch(_){/* 확인하지 못한 파일은 다음 저장에서 다시 검토한다. */}
    }
    const stored=rgRetiredSlots();
    // 목록 반영 지연 한 번으로 재시도 기록을 잃지 않도록 누락이 연속될 때만 비운다.
    const left=stored.filter(r=>!removed.has(r.id)&&(info.byId.has(r.id)||r.missing!==true));
    let changed=left.length!==stored.length;
    for(const r of left){
      const missing=!info.byId.has(r.id);
      if(missing!==!!r.missing){r.missing=missing;changed=true;}
    }
    if(changed){
      if(left.length)rgLsSet(RG_RETIRED_KEY,left);else rgLsDel(RG_RETIRED_KEY);
    }
    return extra.filter(f=>removed.has(f.id)).length;
  }

  async function uploadDriveSlotRG(localLock=false){
    if(typeof window!=='undefined'&&window.__memoStorageLocked){setStatus('저장소 불러오기가 완료되지 않았거나 실패해서 Drive 저장을 막았어. 새로고침 후 다시 시도해줘.','err');return;}
    if(typeof importBusy!=='undefined'&&importBusy){setStatus('JSON 불러오기가 끝난 뒤 다시 시도해줘.','err');return;}
    if(rgDriveUploading||rgDriveRecovering||rgDriveRestoring){setStatus('현재 Drive 작업이 완료될 때까지 기다려줘.','loading');return;}
    rgDriveUploading=true;
    try{window.rgDriveSaveBusy=true;}catch(_){}
    rgDriveDiag('drive.save.start',{cards:Array.isArray(state?.items)?state.items.length:0});
    let mainWriteStarted=false,slotWriteStarted=false,createdSlotId='',observedId='',commit,checkpoint;
    const trackingWindow=typeof window!=='undefined'?window:null;
    let previousProgress,trackingProgress,previousStorageProgress,storageProgress;
    const counts={versionReuse:0,bodyChecks:0,relisted:0,lookups:0,found:0,listOnly:0,limits:0,unlinked:0,changed:0,missing:0,stamp:0,content:0,other:0};
    let result='중단';
    rgNetStats={retries:0,lastRetry:'',lastFailed:'',limits:0,pauseUntil:0};
    try{
      const verifyExport=typeof rgVerifyInlineHashesForExport==='function'?rgVerifyInlineHashesForExport:(typeof trackingWindow?.rgVerifyInlineHashesForExport==='function'?trackingWindow.rgVerifyInlineHashesForExport:null);
      if(verifyExport)await verifyExport(Array.isArray(state?.items)?state.items:[]);
      rgCheckImagesBeforeSave(Array.isArray(state?.items)?state.items:[]);
      setStatus('Drive 저장 준비 중...','loading');
      rgRecordSaveStage('로컬 캐시 준비',0,state.items?.length||0);
      if(trackingWindow){
        previousStorageProgress=trackingWindow.onResultGalleryStorageProgress;
        storageProgress=p=>{
          setStatus('로컬 카드 저장 중 ('+p.done+'/'+p.total+')\n이미지 데이터를 한 카드씩 저장하는 중…','loading');
          if(p.done%256===0||p.done===p.total)rgRecordSaveStage('로컬 카드 저장',p.done,p.total);
        };
        trackingWindow.onResultGalleryStorageProgress=storageProgress;
      }
      if(typeof trackingWindow?.getResultGalleryImageTracking==='function'){
        previousProgress=trackingWindow.onResultGalleryTrackingProgress;
        trackingProgress=p=>setStatus(`로컬 이미지 변경 정보 준비 (${p.done}/${p.total})\n새 이미지 해시 계산 ${p.hashedImages}장`,'loading');
        trackingWindow.onResultGalleryTrackingProgress=trackingProgress;
      }
      {
        const before=Array.isArray(state?.items)?state.items:[];
        rgCheckImagesBeforeSave(before);
        if(before.some(it=>rgHasImageConflict(it)||(it.subs||[]).some(rgHasImageConflict)))throw new Error('이미지 해시 충돌 또는 인라인 형식 오류로 저장을 중단했어. 기존 백업은 그대로야.');
        const ids=new Set();
        for(const card of before){
          const cid=rgNormCardId(card?.id);
          if(!cid||ids.has(cid))throw new Error('카드 ID가 없거나 중복돼 있어. 저장을 중단했어.');
          ids.add(cid);
          const subIds=new Set();
          for(const sub of (card.subs||[])){
            const id=sub.id,sid=rgNormSubId(id);
            if(id!=null&&id!==''&&(typeof id!=='string'||!id.trim()))throw new Error('보조 이미지 ID 형식이 올바르지 않아. 저장을 중단했어.');
            if((!sid&&(sub.thumb||rgImgKey(sub)||rgDeclaredThumbKey(sub)))||subIds.has(sid))throw new Error('보조 이미지 ID가 없거나 중복돼 있어. 저장을 중단했어.');
            if(sid)subIds.add(sid);
          }
        }
      }
      checkpoint=await rgCheckpointStore();
      if(typeof saveResultGalleryToIndexedDBNow==='function')await saveResultGalleryToIndexedDBNow();
      else if(typeof save==='function')save();
      // 로컬 저장 진행 연결은 여기서 해제한다. 저장 도중 다른 편집으로 로컬 저장이 다시 돌아도 Drive 단계 기록을 덮지 않게.
      if(storageProgress&&trackingWindow.onResultGalleryStorageProgress===storageProgress)trackingWindow.onResultGalleryStorageProgress=previousStorageProgress;
      storageProgress=null;
      rgDriveDiag('drive.save.local-done',{cards:state.items?.length||0});
      setStatus('Drive 비교용 카드 정보 준비 중…','loading');
      rgRecordSaveStage('Drive 비교용 카드 정보 준비',0,state.items?.length||0);
      // 메타는 사본, 큰 이미지 문자열은 참조만 유지하여 저장 중 편집과 분리한다.
      const collections=jsonClone(state.collections||[]);
      const items=(Array.isArray(state?.items)?state.items:[]).map(it=>({
        meta:jsonClone(rgStripItem(it)),thumb:it.thumb!=null&&it.thumb!==''?it.thumb:'',key:rgImgKey(it)||rgDeclaredThumbKey(it), // 손상/누락된 thumbKey도 이미지 존재로 유지해 재업로드 우회 차단
        tracking:typeof trackingWindow?.getResultGalleryImageTracking==='function'?trackingWindow.getResultGalleryImageTracking(it):null,
        subs:(it.subs||[]).map(s=>({id:s.id,thumb:s.thumb!=null&&s.thumb!==''?s.thumb:'',key:rgImgKey(s)||rgDeclaredThumbKey(s)}))
      }));
      rgDriveDiag('drive.save.prepared',{cards:items.length});
      // Recheck the snapshot after asynchronous local persistence.
      const snapshot=items.map(item=>({...item.meta,thumb:item.thumb,subs:item.subs.map((s,i)=>({...item.meta.subs?.[i],thumb:s.thumb}))}));
      rgCheckImagesBeforeSave(snapshot);
      const hasRaw=v=>v!=null&&v!==''&&!(typeof v==='string'&&!v.trim());
      const isData=typeof rgIsDataUrl==='function'?rgIsDataUrl:v=>{if(typeof v!=='string')return false;let i=v.indexOf(','),n=0,p=0;if(i<13||!/^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[a-z0-9.+-]+=[^;,]+)*;base64$/i.test(v.slice(0,i)))return false;while(++i<v.length){const c=v.charCodeAt(i);if(c===32||c===9||c===10||c===13)continue;n++;if(c===61){if(++p>2)return false}else if(p||!(c>=65&&c<=90||c>=97&&c<=122||c>=48&&c<=57||c===43||c===47))return false}return n>=4&&n%4===0};
      const hex64=v=>typeof v==='string'&&/^[a-fA-F0-9]{64}$/.test(v)?v.toLowerCase():'';
      const hasConflict=typeof rgHasImageConflict==='function'?rgHasImageConflict:img=>{
        if(!img)return false;
        const tk=hex64(img.thumbKey),rh=hex64(img.rgThumbHash);
        return !!(img.rgHashConflict||(img.thumbStripped!==undefined&&typeof img.thumbStripped!=='boolean')||(img.thumb!=null&&img.thumb!==''&&!isData(img.thumb))||(hasRaw(img.thumbKey)&&!tk)||(hasRaw(img.rgThumbHash)&&!rh)||(tk&&rh&&tk!==rh));
      };
      if(snapshot.some(it=>hasConflict(it)||it.subs.some(hasConflict)))throw new Error('이미지 해시 충돌 또는 인라인 형식 오류로 저장을 중단했어. 기존 백업은 그대로야.');
      const cardIds=new Set();
      for(const item of items){
        const cid=rgNormCardId(item.meta.id);
        if(!cid||cardIds.has(cid))throw new Error('카드 ID가 없거나 중복돼 있어. 저장을 중단했어.');
        cardIds.add(cid);
        item.meta.id=cid;
        const subIds=new Set();
        for(const sub of item.subs){
          const hasRawId=sub.id!==undefined&&sub.id!==null&&sub.id!=='';
          if(hasRawId&&(typeof sub.id!=='string'||!sub.id.trim()))throw new Error('보조 이미지 ID 형식이 올바르지 않아. 저장을 중단했어.');
          const sid=rgNormSubId(sub.id);
          if((sub.thumb||sub.key)&&!sid)throw new Error('보조 이미지 ID가 없거나 중복돼 있어. 저장을 중단했어.');
          if(sid){
            if(subIds.has(sid))throw new Error('보조 이미지 ID가 없거나 중복돼 있어. 저장을 중단했어.');
            subIds.add(sid);
          }
        }
      }
      // v3: 미등록 슬롯과 실제 파일이 있는 손상 슬롯만 보호 검사한다.
      rgRecordSaveStage('Drive 색인 확인',0,items.length);
      setStatus('Drive 백업 색인 확인 중…','loading');
      const [v3,listedImages]=await Promise.all([
        rgNetRetry('Drive 색인 읽기',()=>rgV3Load(localLock)),
        localLock?rgExistingImageIds(true):null
      ]);
      const prevRef=new Map();let prevInfo=null,v2File=null;
      if(v3.index||v3.hasOrphanSlots){
        const curMaxGen=v3.index?rgV3MaxGeneration(v3):0;
        for(const L of RG_V3_SLOTS){
          if(v3.slotStates[L]!=='orphan'&&v3.slotStates[L]!=='broken')continue;
          const all=v3.slotObservedAllIds?.[L];
          const fids=Array.isArray(all)&&all.length?all:(v3.slotObservedIds[L]?[v3.slotObservedIds[L]]:[]);
          for(const fid of fids)try{
            const r=await rgNetRetry('슬롯 '+L+' 보호 확인',()=>{const seenCardIds=new Set();return rgStreamMainSlots(fid,{v3:true,onItem:async it=>{await rgValidateDriveV3Card(it,seenCardIds);}});});
            const h=r?.header;
            const validSlot=h?.kind==='result-gallery-drive-v3-slot'&&h?.version===3&&(typeof rgV3SlotName!=='function'||h?.appFile===rgV3SlotName(L))&&h.letter===L&&rgIsValidV3Gen(h.generation)&&typeof h.itemCount==='number'&&Number.isInteger(h.itemCount)&&h.itemCount>=0&&r.slots[0]?.count===h.itemCount&&(h.collections===undefined||Array.isArray(h.collections));
            if(validSlot&&(!v3.index||Number(h.generation)>=curMaxGen)){
              const pe=new Error('슬롯 '+L+'에 현재 색인에 반영되지 않은 최신 백업(세대 '+h.generation+')이 있어 덮어쓰기를 중단했어. 불러오기에서 "색인 재구성"을 먼저 실행해줘.');
              pe.rgProtectAbort=true;throw pe;
            }
          }catch(e){
            if(e?.rgProtectAbort)throw e;
            const isConfirmedCorrupt=e instanceof SyntaxError||!!e?.rgSlotCorrupt;
            if(!isConfirmedCorrupt||rgIsTransientOrAuthError(e))throw new Error('슬롯 '+L+'의 기존 파일 상태를 확인할 수 없어 덮어쓰기를 중단했어: '+(e?.message||e));
          }
        }
        }
      if(v3.index){
        for(const r of (Array.isArray(v3.index.ref)?v3.index.ref:[]))prevRef.set(r[0],{id:r[0],imageFileId:r[1],imageSig:r[2],rgImageRevision:r[3],rgTrackingVersion:r[4],imageStamp:r[5]||'',imageFormatVer:Number(r[6])||0,imageOwnerProof:typeof r[7]==='string'?r[7]:''});
        const latest=rgV3LatestValid(v3);
        if(latest)prevInfo={count:Number(latest.entry.itemCount)||0,savedAt:latest.entry.savedAt,label:'슬롯 '+latest.letter};
        // 연결 복구: 원래 이미지가 없는 카드(emptySig)는 제외하고, 이미지가 있는데 연결만 빈 카드만 이전 슬롯에서 찾는다.
        const emptyVisualSig=await rgStrongImageSig({thumb:'',subs:[]});
        const emptyIds=new Set([...prevRef.values()].filter(p=>!p.imageFileId&&p.imageSig&&p.imageSig!==emptyVisualSig).map(p=>p.id));
        if(emptyIds.size&&latest){
          const older=RG_V3_SLOTS.filter(L=>L!==latest.letter&&v3.slotStates[L]==='ok').sort((a,b)=>Number(v3.index.slots[b].generation)-Number(v3.index.slots[a].generation));
          let filled=0;
          rgDriveDiag('drive.save.ref-recover-start',{cards:emptyIds.size});
          for(const L of older){
            if(!emptyIds.size)break;
            const e=v3.index.slots[L],total=Number(e.bytes)||0;
            rgRecordSaveStage('이전 슬롯 '+L+'에서 이미지 연결 찾기',filled,emptyIds.size+filled);
            await rgNetRetry('이전 슬롯 '+L+' 읽기',()=>rgStreamMainSlots(e.fileId,{v3:true,onItem:async it=>{
              if(!it||!emptyIds.has(it.id)||!it.imageFileId)return;
              const p=prevRef.get(it.id);
              if(!p||p.imageSig!==it.imageSig)return; // 그림 구성이 같은 경우만
              p.imageFileId=it.imageFileId;p.imageStamp=it.imageStamp||'';p.imageFormatVer=Number(it.rgImageFormatVer)||0;p.imageOwnerProof=typeof it.rgImageOwnerProof==='string'?it.rgImageOwnerProof:'';emptyIds.delete(it.id);filled++;
            },onProgress:read=>setStatus('이미지 연결이 빈 카드 '+(emptyIds.size+filled)+'장 · 이전 슬롯 '+L+'에서 찾는 중… '+rgMb(read)+(total?' / '+rgMb(total):'')+'\n찾음 '+filled+'장','loading')}));
          }
          rgDriveDiag('drive.save.ref-recover-end',{cards:filled,missing:emptyIds.size});
        }
      }else{
        // 첫 v3 저장: 구형 v2 백업을 흘려 읽어 최신 슬롯의 비교 정보만 뽑는다(이미지 재업로드 방지). v2 파일은 건드리지 않는다.
        v2File=await findDriveFileByName(rgMainFileName());
        if(v2File){
          rgRecordSaveStage('구형 v2 백업에서 비교 정보 읽기',0,items.length);
          const total=Number(v2File.size)||0,mb=n=>(n/1048576).toFixed(0)+'MB';
          const r2=await rgStreamMainSlots(v2File.id,{
            itemFilter:si=>si===0,
            onItem:async it=>{if(it&&it.id)prevRef.set(it.id,{id:it.id,imageFileId:it.imageFileId,imageSig:it.imageSig,rgImageRevision:it.rgImageRevision,rgTrackingVersion:it.rgTrackingVersion,imageStamp:it.imageStamp||'',imageFormatVer:Number(it.rgImageFormatVer)||0,imageOwnerProof:typeof it.rgImageOwnerProof==='string'?it.rgImageOwnerProof:''});},
            onProgress:read=>setStatus('첫 v3 저장: 구형 백업에서 비교 정보 읽는 중… '+mb(read)+(total?' / '+mb(total):''),'loading')
          });
          if(r2.slots[0])prevInfo={count:r2.slots[0].count,savedAt:r2.slots[0].meta.savedAt,label:'구형 v2 최신 슬롯'};
        }
      }
      // 카드 수 급감 확인: 직전 정상 백업보다 10% 이상 적으면 묻는다.
      if(prevInfo&&prevInfo.count>0&&items.length<prevInfo.count*0.9){
        const pct=Math.round((1-items.length/prevInfo.count)*100);
        const ok=await driveConfirm('지금 저장할 카드는 '+items.length+'장이야.\n직전 백업('+prevInfo.label+' · '+rgFormatSavedAt(prevInfo.savedAt)+')은 '+prevInfo.count+'장이라 '+pct+'% 적어.\n그래도 저장할까?');
        if(!ok){const ce=new Error('카드 수가 크게 줄어 저장을 취소했어. 기존 백업은 그대로야.');ce.rgUserCancel=true;throw ce;}
      }
      const target=rgV3PickTarget(v3);
      setStatus('기존 Drive 이미지 파일 확인 중...','loading');
      rgRecordSaveStage('Drive 파일 목록 확인',0,items.length);
      let existing=listedImages||await rgExistingImageIds(true);
      checkpoint.select(v2File?.id);
      const claimedIds=new Set();
      const refFileOwners=new Map();
      const markOwner=(fid,cid)=>{
        if(!fid)return;
        let s=refFileOwners.get(fid);
        if(!s)refFileOwners.set(fid,s=new Set());
        s.add(cid);
      };
      for(const p of prevRef.values())markOwner(p.imageFileId,p.id);
      const preCheckpoints=new Map();
      for(const it of items){
        const d=checkpoint.get(it.meta.id,existing);
        if(d){preCheckpoints.set(it.meta.id,d);markOwner(d.id,it.meta.id);}
      }
      // 목록 반영이 늦으면 개별 조회 전에 최신 목록을 한 번 더 읽는다.
      const absent=new Set();
      for(const it of items){
        const p=prevRef.get(it.meta.id),d=preCheckpoints.get(it.meta.id);
        if(p?.imageFileId&&!existing.has(p.imageFileId))absent.add(p.imageFileId);
        if(d?.id&&!existing.has(d.id))absent.add(d.id);
      }
      if(absent.size>32){
        counts.relisted++;
        existing=await rgExistingImageIds(true);
      }
      const checkedMissing=new Map();
      let missingChecksDone;
      async function checkMissing(id){
        if(!id||existing.has(id))return;
        if(!checkedMissing.has(id)){
          if(counts.lookups>=64){
            // 진행 중인 응답까지 확인한다. 목록이 실제 파일을 빠뜨렸다면 대량 중복 생성을 막는다.
            missingChecksDone??=Promise.all(checkedMissing.values());
            await missingChecksDone;
            if(counts.found)throw new Error('Drive 목록에서 실제 파일이 누락돼 중복 업로드를 막기 위해 중단했어. 잠시 뒤 다시 저장해줘.');
            // 목록을 두 번 읽고 개별 조회도 모두 404/휴지통이면 상한 때문에 매번 저장이 막히지 않도록 한다.
            counts.listOnly++;
            return;
          }
          counts.lookups++;
          checkedMissing.set(id,rgFindMissingImage(id,existing).then(found=>{if(found)counts.found++;}));
        }
        await checkedMissing.get(id);
      }
      const rgImgOwnerProof=async(cardId,fileId,stamp,sig,fmtVer)=>{
        if(!cardId||!fileId||!stamp||!sig||!(Number(fmtVer)>=4)||typeof rgSha256!=='function')return '';
        return 'own:'+await rgSha256(JSON.stringify(['rg-img-owner-v4',String(cardId),String(fileId),String(stamp),String(sig),Number(fmtVer)]));
      };
      const rgImgFileNameConsistent=async(fileName,cardId,sig)=>{
        if(typeof fileName!=='string'||!fileName)return true;
        const sigHex=String(sig||'').startsWith('sha256:')?String(sig).slice(7):'';
        if(!sigHex)return true;
        const base=rgImgFileName(cardId).replace(/\.json$/,'');
        const idTag=/[^a-zA-Z0-9_-]/.test(String(cardId||''))&&typeof rgSha256==='function'?'_'+(await rgSha256(String(cardId))).slice(0,12):'';
        if(fileName===base+idTag+'_'+sigHex+'.json')return true;
        return !/^rg_img_.+_[a-f0-9]{64}\.json$/i.test(fileName);
      };
      const isExclusiveOwner=(fid,cid)=>{const s=refFileOwners.get(fid);return !s||(s.size===1&&s.has(cid));};
      const mainItems=new Array(items.length);let uploaded=0,skipped=0,migrated=0,idx=0,cached=0,rehashedCards=0,resumed=0,checkpointed=0;
      let cursor=0,firstError=null,lastProgress=0;
      function progress(force=false){
        const now=Date.now();if(!force&&now-lastProgress<150)return;lastProgress=now;
        rgRecordSaveStage('Drive 카드 변경 확인',idx,items.length);
        setStatus('카드 변경 확인 ('+idx+'/'+items.length+')\n새 파일 '+uploaded+' · 재사용 '+skipped+' · 저장된 해시 재사용 '+cached+'카드\n중단 전 작업 재사용 '+resumed+'카드 · 구형 백업 내용 비교 '+migrated+'카드\n재개 정보 기록 '+checkpointed+'카드 · 최대 3카드씩 처리 중','loading');
      }
      async function processItem(item,index){
        const meta=item.meta,prev=prevRef.get(meta.id);
        const tracked=item.tracking;
        const sig=tracked?tracked.signature:await rgStrongImageSig(item);
        if(tracked)cached++;else{
          rehashedCards++;delete meta.rgImageRevision;delete meta.rgImageSignature;delete meta.rgImageManifest;delete meta.rgTrackingVersion;
        }
        meta.imagesStripped=true;meta.imageSig=sig;
        meta.imageHadVisual=!!(item.thumb||item.key)||item.subs.some(s=>s.thumb||s.key);
        delete meta.imageUploadError;delete meta.rgImageFormatVer;delete meta.rgImageOwnerProof;
        const fmtVer=typeof RG_IMG_PAYLOAD_FMT_VER==='number'?RG_IMG_PAYLOAD_FMT_VER:4;
        if(!meta.imageHadVisual){delete meta.rgImageOwnerProof;meta.imageFileId='';delete meta.imageStamp;mainItems[index]=meta;idx++;progress();return;}
        if(prev?.imageFileId&&prev.imageSig===sig&&!existing.has(prev.imageFileId))await checkMissing(prev.imageFileId);
        const sameRevision=tracked&&prev?.rgTrackingVersion===tracked.version&&prev.rgImageRevision===tracked.revision&&prev.imageSig===sig;
        const curImgStamp=existing.stamps?.get?.(prev?.imageFileId)||'';
        const hasVerifiedStamp=!!(prev?.imageStamp&&curImgStamp&&curImgStamp===prev.imageStamp);
        const hasVerifiedFormat=Number(prev?.imageFormatVer)>=fmtVer;
        const prevExclusive=!!(prev?.imageFileId&&isExclusiveOwner(prev.imageFileId,meta.id)&&!claimedIds.has(prev.imageFileId));
        const prevAdvanced=!!(prev?.imageStamp&&prev.imageSig===sig&&curImgStamp&&!hasVerifiedStamp&&rgImageVersionAdvanced(prev.imageStamp,curImgStamp));
        const expectedPrevProof=(hasVerifiedStamp||prevAdvanced)&&hasVerifiedFormat&&prev?.imageFileId?await rgImgOwnerProof(meta.id,prev.imageFileId,prev.imageStamp,sig,fmtVer):'';
        const prevOwnerOk=!!(expectedPrevProof&&prev?.imageOwnerProof===expectedPrevProof);
        const prevNameOk=prev?.imageFileId?await rgImgFileNameConsistent(existing.names?.get?.(prev.imageFileId)||'',meta.id,sig):false;
        let reusable=prev&&prev.imageFileId&&existing.has(prev.imageFileId)&&hasVerifiedStamp&&hasVerifiedFormat&&prevExclusive&&prevOwnerOk&&prevNameOk&&(sameRevision||prev.imageSig===sig);
        if(reusable)claimedIds.add(prev.imageFileId);
        let reuseId=reusable?prev.imageFileId:'',reuseStamp=reusable?curImgStamp:'',reuseProof=reusable?expectedPrevProof:'';
        const done=!reusable?preCheckpoints.get(meta.id):null;
        if(done?.id&&done.sig===sig&&!existing.has(done.id))await checkMissing(done.id);
        const doneExclusive=!!(done?.id&&isExclusiveOwner(done.id,meta.id)&&!claimedIds.has(done.id));
        const doneStampMatch=!!(done&&done.sig===sig&&done.stamp&&existing.has(done.id)&&existing.stamps?.get?.(done.id)===done.stamp&&!(done.id===prev?.imageFileId&&prev.imageStamp&&!hasVerifiedStamp));
        const doneHasFormat=Number(done?.fmtVer)>=fmtVer;
        const doneCurrent=done?.id?existing.stamps.get(done.id):'';
        const doneAdvanced=!!(doneCurrent&&done.sig===sig&&done.stamp&&done.id!==prev?.imageFileId&&done.stamp!==doneCurrent&&rgImageVersionAdvanced(done.stamp,doneCurrent));
        const expectedDoneProof=(doneStampMatch||doneAdvanced)&&doneHasFormat&&done?.id?await rgImgOwnerProof(meta.id,done.id,done.stamp,sig,fmtVer):'';
        const doneOwnerOk=!!(expectedDoneProof&&done?.itemId===meta.id&&done?.ownerProof===expectedDoneProof);
        const doneNameOk=(doneStampMatch||doneAdvanced)&&done?.id?await rgImgFileNameConsistent(existing.names?.get?.(done.id)||'',meta.id,sig):false;
        if(!reusable&&doneStampMatch&&doneHasFormat&&doneExclusive&&doneOwnerOk&&doneNameOk){reusable=true;reuseId=done.id;reuseStamp=done.stamp;reuseProof=expectedDoneProof;claimedIds.add(done.id);resumed++;}
        const verifyTargets=[];
        if(!reusable){
          if(prevAdvanced&&prevExclusive&&prevOwnerOk&&prevNameOk)
            verifyTargets.push({id:prev.imageFileId,beforeStamp:curImgStamp,advanced:true,fromCheckpoint:false});
          if(doneAdvanced&&doneExclusive&&doneOwnerOk&&doneNameOk)
            verifyTargets.push({id:done.id,beforeStamp:doneCurrent,advanced:true,fromCheckpoint:true});
          if(prev?.imageFileId&&existing.has(prev.imageFileId)&&curImgStamp&&!claimedIds.has(prev.imageFileId)&&(!prev.imageStamp||(hasVerifiedStamp&&(!hasVerifiedFormat||!prevExclusive||!prevOwnerOk||!prevNameOk)))){
            let sigMatches=prev.imageSig===sig;
            if(!sigMatches&&prev.imageSig&&!String(prev.imageSig).startsWith('sha256:')){
              const legSig=typeof rgLegacyItemImageSig==='function'?await rgLegacyItemImageSig(item):
                (item.key||item.subs.some(s=>s&&s.key))&&typeof rgImgData==='function'?await (async()=>{
                  const md=item.thumb||(item.key?await rgImgData(item):''),ps=[];
                  for(const s of item.subs){
                    const sd=s&&s.thumb?s.thumb:(s&&s.key?await rgImgData(s):'');
                    ps.push(((s&&s.id)||'')+':'+sd.length);
                  }
                  return 'm:'+md.length+'|'+ps.join('|');
                })():rgItemImageSig(item);
              sigMatches=prev.imageSig===legSig;
            }
            if(sigMatches)verifyTargets.push({id:prev.imageFileId,beforeStamp:curImgStamp,fromCheckpoint:false});
          }
          if(doneStampMatch&&!claimedIds.has(done.id)&&(!doneHasFormat||!doneExclusive||!doneOwnerOk||!doneNameOk)&&!verifyTargets.some(c=>c.id===done.id))
            verifyTargets.push({id:done.id,beforeStamp:done.stamp,fromCheckpoint:true});
        }
        async function validImageBody(legacy){
          return !!(legacy&&typeof legacy==='object'&&!Array.isArray(legacy)&&(Object.getPrototypeOf(legacy)===null||Object.getPrototypeOf(Object.getPrototypeOf(legacy))===null)&&legacy.kind==='result-gallery-item-images'&&legacy.itemId===meta.id&&
             (!('thumb' in legacy)||legacy.thumb===undefined||legacy.thumb===''||isData(legacy.thumb))&&
             (legacy.subs===undefined||(Array.isArray(legacy.subs)&&Array.from(legacy.subs).every(s=>s&&typeof s==='object'&&!Array.isArray(s)&&(!('id' in s)||s.id==null||typeof s.id==='string'||Number.isFinite(s.id))&&(!('thumb' in s)||s.thumb===undefined||s.thumb===''||isData(s.thumb)))))&&
             await rgSameImageContents(item,legacy)&&(!String(sig||'').startsWith('sha256:')||await rgStrongImageSig(legacy)===sig));
        }
        // 실제 업로드와 버전 변경 검증에서 동일한 JSON을 사용한다. 일반 재사용 때는 읽지 않는다.
        let payload,localDigest;
        async function getPayload(){
          if(payload)return payload;
          const mainData=(item.thumb||item.key)?await rgImgData(item):'';
          if((item.thumb||item.key)&&!isData(mainData))throw new Error('썸네일 저장소에서 대표 이미지를 읽지 못해 저장을 중단했어. 기존 백업은 그대로야.');
          const subsData=[];
          for(const s of item.subs){
            if(!(s.thumb||s.key))continue;
            const d=await rgImgData(s);
            if(!isData(d))throw new Error('썸네일 저장소에서 보조 이미지를 읽지 못해 저장을 중단했어. 기존 백업은 그대로야.');
            subsData.push({id:s.id,thumb:d});
          }
          const imgPayload={version:1,kind:'result-gallery-item-images',itemId:meta.id,thumb:mainData,subs:subsData};
          if(String(sig||'').startsWith('sha256:')&&(await rgStrongImageSig(imgPayload))!==sig)throw new Error('업로드할 이미지 내용과 검증 서명이 일치하지 않아 저장을 중단했어. 기존 백업은 그대로야.');
          payload=imgPayload;
          return payload;
        }
        async function matchesBytes(sha,size){
          if(!localDigest){
            const bytes=new TextEncoder().encode(JSON.stringify(await getPayload()));
            const hash=await crypto.subtle.digest('SHA-256',bytes);
            localDigest={size:String(bytes.length),sha:Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')};
          }
          return localDigest.sha===sha&&localDigest.size===String(size);
        }
        let contentMismatch=false;
        for(const cand of verifyTargets){
          if(claimedIds.has(cand.id))continue;
          const sha=cand.advanced&&existing.sha256?.get(cand.id);
          if(sha){
            if(!await matchesBytes(sha,JSON.parse(cand.beforeStamp)[2])){contentMismatch=true;continue;}
          }else{
            counts.bodyChecks++;
            let legacy;
            try{legacy=await rgNetRetry('기존 이미지 파일 읽기',()=>readDriveFile(cand.id,null,true));}
            catch(e){if(!(e instanceof SyntaxError))throw e;}
            if(!await validImageBody(legacy)){contentMismatch=true;continue;}
            const after=await rgNetRetry('이미지 파일 상태 확인',()=>rgGetImageMeta(cand.id));
            if(!after||rgDriveFileStamp(after)!==cand.beforeStamp)continue;
          }
          if(claimedIds.has(cand.id))continue;
          claimedIds.add(cand.id);
          reusable=true;reuseId=cand.id;reuseStamp=cand.beforeStamp;
          reuseProof=await rgImgOwnerProof(meta.id,cand.id,reuseStamp,sig,fmtVer);
          if(cand.advanced)counts.versionReuse++;
          if(cand.fromCheckpoint)resumed++;else if(!cand.advanced)migrated++;
          if(!cand.advanced||cand.fromCheckpoint){
            await checkpoint.put(meta.id,{id:reuseId,sig,stamp:reuseStamp,fmtVer,itemId:meta.id,ownerProof:reuseProof});checkpointed++;
          }
          break;
        }
        if(reusable){meta.imageFileId=reuseId;meta.imageStamp=reuseStamp||curImgStamp||'';meta.rgImageFormatVer=fmtVer;if(reuseProof)meta.rgImageOwnerProof=reuseProof;skipped++;}
        else{
          const imgPayload=await getPayload();
          const idTag=/[^a-zA-Z0-9_-]/.test(String(meta.id||''))&&typeof rgSha256==='function'?'_'+(await rgSha256(String(meta.id))).slice(0,12):'';
          const name=rgImgFileName(meta.id).replace(/\.json$/,'')+idTag+'_'+sig.slice(7)+'.json';
          const written=await rgNetRetryCreate('새 이미지 파일 업로드',name,()=>writeDriveFile(null,imgPayload,name),existing,async candMeta=>{
            if(!candMeta?.id||claimedIds.has(candMeta.id)||!isExclusiveOwner(candMeta.id,meta.id))return false;
            const beforeStamp=rgDriveFileStamp(candMeta);
            if(candMeta.sha256Checksum)return matchesBytes(rgNormHex64(candMeta.sha256Checksum),candMeta.size);
            if(!beforeStamp||typeof readDriveFile!=='function'||typeof rgSameImageContents!=='function'||typeof rgReadFileStamp!=='function')return false;
            let body;
            try{body=await readDriveFile(candMeta.id,null,true);}
            catch(e){
              if((typeof rgIsTransientOrAuthError==='function'&&rgIsTransientOrAuthError(e))||!(e instanceof SyntaxError))throw e;
              return false;
            }
            if(!await validImageBody(body))return false;
            const afterStamp=rgDriveFileStamp(await rgGetImageMeta(candMeta.id));
            return !!(afterStamp&&afterStamp===beforeStamp);
          });
          if(!written?.id)throw new Error('새 이미지 파일 ID를 확인하지 못했어.');
          claimedIds.add(written.id);
          meta.imageFileId=written.id;meta.rgImageFormatVer=fmtVer;uploaded++;
          if(contentMismatch)counts.content++;
          else if(!prev?.imageFileId)counts.unlinked++;
          else if(prev.imageSig!==sig)counts.changed++;
          else if(!existing.has(prev.imageFileId))counts.missing++;
          else if(!hasVerifiedStamp&&!prevAdvanced)counts.stamp++;
          else counts.other++;
          // Persist a completed upload too, so a later main-file failure doesn't repeat it.
          // Metadata from the upload response describes the exact write, without a racing read.
          const stamp=rgDriveFileStamp(written);meta.imageStamp=stamp||'';
          if(checkpoint.persistent&&!stamp)throw new Error('업로드는 완료됐지만 파일 변경 검증 정보를 받지 못했어. 기존 메인 백업은 유지돼.');
          const uploadProof=stamp?await rgImgOwnerProof(meta.id,written.id,stamp,sig,fmtVer):'';
          if(uploadProof)meta.rgImageOwnerProof=uploadProof;
          if(stamp){await checkpoint.put(meta.id,{id:written.id,sig,stamp,fmtVer,itemId:meta.id,ownerProof:uploadProof});checkpointed++;}
        }
        mainItems[index]=meta;idx++;progress();
      }
      async function worker(){
        while(!firstError){
          const index=cursor++;if(index>=items.length)return;
          try{await processItem(items[index],index);}catch(e){if(!firstError)firstError=e;}
        }
      }
      await Promise.all(Array.from({length:Math.min(3,items.length)},()=>worker()));
      progress(true);
      if(firstError)throw firstError;
      const finalImgIds=new Set();
      for(const m of mainItems){
        if(m&&m.imageFileId){
          if(finalImgIds.has(m.imageFileId))throw new Error('서로 다른 카드에 같은 이미지 파일 ID가 중복 연결돼 저장을 중단했어. 기존 백업은 그대로야.');
          finalImgIds.add(m.imageFileId);
        }
      }
      const savedAt=nowIso();
      const prevMaxGen=rgV3MaxGeneration(v3);
      if(!Number.isSafeInteger(prevMaxGen)||prevMaxGen<0||prevMaxGen>=Number.MAX_SAFE_INTEGER-1)throw new Error('Drive 백업 세대 번호가 안전 정수 범위를 벗어나 저장을 중단했어.');
      const generation=prevMaxGen+1;
      const slotHeader={version:3,kind:'result-gallery-drive-v3-slot',appFile:rgV3SlotName(target),letter:target,generation,savedAt,device:deviceName(),app:appLabel(),itemCount:mainItems.length,collections};
      rgRecordSaveStage('슬롯 '+target+' 본문 구성',0,mainItems.length);
      const slotBlob=await rgV3SlotBlob(slotHeader,mainItems,target);
      // 슬롯을 덮어쓰기 전에 색인이 다른 탭/기기에서 변경되지 않았는지 먼저 확인한다.
      if(!localLock)commit=await acquireDriveCommit();
      rgRecordSaveStage('슬롯 쓰기 전 색인 확인',idx,items.length);
      // 아래 checkTargetStampBeforeWrite에서 매 시도마다 색인 둘과 대상 슬롯을 연속 검증한다.
      // 대상 자리 파일: 로드 시점 관측 파일 ID·스탬프와 현재 상태를 엄격히 대조하며, 존재하는 파일의 스탬프 누락도 거부한다.
      const prevSlotEntry=v3.index?.slots?.[target]||null;
      observedId=(v3.slotObservedIds&&target in v3.slotObservedIds)?(v3.slotObservedIds[target]||''):(prevSlotEntry?.fileId||'');
      const observedStamp=(v3.slotObservedStamps&&target in v3.slotObservedStamps)?(v3.slotObservedStamps[target]||''):'';
      const oldSlotId=observedId||prevSlotEntry?.fileId||'';
      const checkTargetStampBeforeWrite=async()=>{
        if(!localLock)await rgV3CheckUnchanged(v3);
        let curId=oldSlotId;
        let curTargetStamp='';
        if(curId){
          try{curTargetStamp=(await rgReadFileStamp(curId))||'';}
          catch(err){if(rgIsTransientOrAuthError(err))throw rgV3NetUnknown('Drive 슬롯 '+target+' 파일 확인을',err);curId='';curTargetStamp='';}
        }
        if(!curId){
          const f=await findDriveFileByName(rgV3SlotName(target));
          if(f&&f.id){
            curId=f.id;
            curTargetStamp=(await rgReadFileStamp(f.id))||'';
          }
        }
        if(curId&&!curTargetStamp){
          
          throw new Error('Drive 슬롯 '+target+' 파일의 변경 검증 정보를 받지 못해 덮어쓰기를 중단했어. 기존 백업은 그대로야.');
        }
        if(curId!==observedId||curTargetStamp!==observedStamp){
          
          throw new Error('다른 기기나 탭에서 슬롯 '+target+' 파일이 이미 생성 또는 변경돼 저장을 중단했어. 기존 백업은 그대로야.');
        }
        
        return null;
      };
      await rgNetRetry('슬롯 '+target+' 파일 확인',()=>localLock?
        Promise.all([rgCheckSaveIndexes(v3),checkTargetStampBeforeWrite()]):checkTargetStampBeforeWrite());
      setStatus('슬롯 '+target+' 저장 중… ('+formatBytes(slotBlob.size)+')\n새 이미지 파일 '+uploaded+' · 기존 재사용 '+skipped,'loading');
      rgRecordSaveStage('Drive 슬롯 '+target+' 저장',idx,items.length);
      slotWriteStarted=true;
      const writtenSlot=await rgWriteMainBlobRetry('슬롯 '+target+' 저장',null,slotBlob,rgV3SlotName(target),async()=>{
        await rgV3CheckUnchanged(v3);
        const curF=await findDriveFileByName(rgV3SlotName(target));
        if(curF?.id&&curF.id!==observedId){
          if(await rgVerifyMainBlob(curF.id,slotBlob))return {id:curF.id,name:rgV3SlotName(target)};
          throw new Error('다른 기기나 탭에서 슬롯 '+target+' 파일이 이미 생성돼 저장을 중단했어. 기존 백업은 그대로야.');
        }
        return null;
      });
      if(!writtenSlot?.id)throw new Error('슬롯 '+target+' 파일 ID를 확인하지 못했어.');
      createdSlotId=writtenSlot.id;
      const stampBeforeVerify=rgDriveFileStamp(writtenSlot)||await rgNetRetry('슬롯 '+target+' 사전 상태 확인',()=>rgReadFileStamp(writtenSlot.id));
      if(!stampBeforeVerify)throw new Error('슬롯 '+target+' 파일의 사전 변경 검증 정보를 받지 못했어.');
      rgRecordSaveStage('슬롯 '+target+' 저장 후 내용 검증',idx,items.length);
      if(!await rgNetRetry('슬롯 '+target+' 검증',()=>rgVerifyMainBlob(writtenSlot.id,slotBlob)))throw new Error('슬롯 '+target+' 저장 후 검증 내용이 일치하지 않아.');
      // 슬롯을 다시 읽은 뒤 상태와 두 색인을 함께 대조한다. 이 사이에는 다른 쓰기가 없다.
      const [slotStamp]=await Promise.all([
        rgNetRetry('슬롯 '+target+' 상태 확인',()=>rgReadFileStamp(writtenSlot.id)),
        localLock?rgNetRetry('색인 변경 확인',()=>rgCheckSaveIndexes(v3)):null
      ]);
      if(!slotStamp||slotStamp!==stampBeforeVerify)throw new Error('슬롯 '+target+' 저장 검증 중 파일이 변경돼 색인 확정을 중단했어. 기존 백업은 그대로야.');
      // 커밋: 검증을 통과한 뒤에만 색인을 바꾼다.
      rgRecordSaveStage('색인 변경 확인',idx,items.length);
      if(!localLock)await rgNetRetry('색인 변경 확인',()=>rgV3CheckUnchanged(v3));
      const newIndex={version:3,kind:'result-gallery-drive-v3-index',appFile:rgV3IndexName(),updatedAt:nowIso(),latest:target,slots:{},
        ref:mainItems.map(m=>[m.id,m.imageFileId||'',m.imageSig||'',m.rgImageRevision??null,m.rgTrackingVersion??null,m.imageStamp||'',m.rgImageFormatVer||0,m.rgImageOwnerProof||''])};
      for(const L of RG_V3_SLOTS)newIndex.slots[L]=v3.index?.slots?.[L]||null;
      newIndex.slots[target]={fileId:writtenSlot.id,generation,savedAt,device:slotHeader.device,app:slotHeader.app,itemCount:mainItems.length,bytes:slotBlob.size,stamp:slotStamp};
      const indexBlob=new Blob([JSON.stringify(newIndex)],{type:'application/json'});
      rgRecordSaveStage('색인 저장',idx,items.length);
      if(commit){
        await commit.verify();
        await rgNetRetry('색인 쓰기 직전 변경 확인',()=>rgV3CheckUnchanged(v3));
      }
      const previous=rgRecordOldSlot(v3,target,oldSlotId,observedStamp);
      mainWriteStarted=true;
      const writtenIndex=await rgWriteMainBlobRetry('색인 저장',v3.indexFile?.id||null,indexBlob,rgV3IndexName(),async()=>{
        try{await rgV3CheckUnchanged(v3);return null;}
        catch(e){
          const curI=v3.indexFile?.id?v3.indexFile:(await findDriveFileByName(rgV3IndexName()));
          if(curI?.id&&await rgVerifyMainBlob(curI.id,indexBlob))return {id:curI.id,name:rgV3IndexName()};
          throw e;
        }
      });
      if(!writtenIndex?.id||!await rgNetRetry('색인 검증',()=>rgVerifyMainBlob(writtenIndex.id,indexBlob)))throw new Error('색인 저장 후 검증 내용이 일치하지 않아.');
      let backupNote='',backupSavedOk=false,backupWrite=null;
      try{
        rgRecordSaveStage('예비 색인 변경 확인',idx,items.length);
        await rgNetRetry('예비 색인 변경 확인',()=>rgV3CheckBackupUnchanged(v3));
        rgRecordSaveStage('예비 색인 저장',idx,items.length);
        if(commit)await commit.verify();
        const wb=await rgWriteMainBlobRetry('예비 색인 저장',v3.backupFile?.id||null,indexBlob,rgV3IndexBackupName(),async()=>{
          try{await rgV3CheckBackupUnchanged(v3);return null;}
          catch(e){
            const curB=v3.backupFile?.id?v3.backupFile:(await findDriveFileByName(rgV3IndexBackupName()));
            if(curB?.id&&await rgVerifyMainBlob(curB.id,indexBlob))return {id:curB.id,name:rgV3IndexBackupName()};
            throw e;
          }
        });
        if(!wb?.id)throw new Error('예비 색인 ID 확인 실패');
        backupWrite=wb;
        backupSavedOk=true;
      }catch(be){backupNote='\n예비 색인 저장은 실패했어. 다음 저장 때 다시 써: '+((be&&be.message)||be);}
      // 잠금 방식에 관계없이 같은 검증·재조회 기준으로 두 색인과 슬롯 목록을 확인한다.
      const {mains,backups,backupOK,files:finalFiles}=await rgConfirmSavedIndexes(writtenIndex,backupWrite,indexBlob);
      const confirmedMain=mains[0],confirmedBackup=backups[0];
      if(backupWrite&&!backupOK){
        backupSavedOk=false;
        backupNote='\n예비 색인 검증에 실패했어. 이전 슬롯 파일을 보존했어.';
      }
      if(localLock&&rgV3ValidIndex(newIndex)){
        rememberDriveCopy(confirmedMain,newIndex);
        if(backupSavedOk&&confirmedBackup)rememberDriveCopy(confirmedBackup,newIndex);
      }
      if(backupSavedOk)try{
        await checkpoint.finish(mainItems);
      }catch(_){backupNote+='\n저장은 완료됐지만 재개 정보 정리에 실패했어. 다음 저장 때 다시 정리할게.';}
      if(backupSavedOk&&backupWrite&&confirmedMain?.id===writtenIndex.id&&confirmedBackup?.id===backupWrite.id)try{
        const removed=await rgPruneOldSlots(newIndex,finalFiles,confirmedMain,confirmedBackup,previous,commit,v3.listedFiles);
        if(removed)backupNote+='\n이전 저장본 '+removed+'개 정리 완료';
      }catch(_){/* 정리 실패는 확인된 백업의 성공 여부와 분리한다. */}
      const kept=RG_V3_SLOTS.filter(L=>newIndex.slots[L]).map(L=>L+'(세대 '+newIndex.slots[L].generation+')').join(' · ');
      setStatus('Drive 저장 완료!\n슬롯 '+target+' · 세대 '+generation+' · '+rgFormatSavedAt(savedAt)+' · 카드 '+mainItems.length+'장 · '+formatBytes(slotBlob.size)+'\n보관 중인 슬롯: '+kept+'\n새 이미지 파일 '+uploaded+' · 기존 재사용 '+skipped+'\n저장된 해시 재사용 '+cached+'카드 · 전체 해시 계산 '+rehashedCards+'카드\n중단 전 작업 재사용 '+resumed+'카드\n검증 OK'+(migrated?' · 기존 형식 내용 비교 '+migrated+'개':'')+(v2File?'\n구형 v2 백업은 그대로 보존했어.':'')+backupNote,'ok');
      safeToast('☁️ Drive 저장 완료 · 슬롯 '+target+' (세대 '+generation+')'+(rgNetStats&&rgNetStats.retries?' · 네트워크 재시도 '+rgNetStats.retries+'회':''));
      rgRecordSaveStage('Drive 저장 완료',idx,items.length);
      rgDriveDiag('drive.save.end',{cards:items.length,uploaded,skipped});
      rgDriveHistoryResolve();
      result='완료';
    }catch(e){
      if(!mainWriteStarted&&createdSlotId&&createdSlotId!==observedId)try{
        const referenced=await rgIsSlotIdReferenced(createdSlotId);
        if(!referenced)await driveFetch(DRIVE_API+'/'+encodeURIComponent(createdSlotId),{method:'DELETE'});
      }catch(_){}
      rgDriveDiag('drive.save.error',{cards:state.items?.length||0});
      if(!(e&&e.rgUserCancel))try{
        const st=rgLsGet('rg_drive_last_stage_v1',null);
        rgDriveHistoryAdd({at:new Date().toISOString(),stage:st?.phase?(st.phase+' ('+(st.done??'?')+'/'+(st.total??'?')+')'):'?',error:String((e&&e.message)||e),mainWriteStarted,mainRead:rgTakeMainReadDiag(),
          netRetries:rgNetStats?rgNetStats.retries:0,failedRequest:rgNetStats?(rgNetStats.lastFailed||''):''});
      }catch(_){}
      setStatus((mainWriteStarted?'Drive 색인 저장 결과를 확인하지 못했어. 백업 목록을 다시 확인해줘.':slotWriteStarted?'Drive 저장을 중단했어. 백업 색인은 바꾸지 않았어. 쓰던 가장 오래된 슬롯은 다음 저장 때 다시 써.':'Drive 저장을 중단했어. 기존 백업은 변경하지 않았어.')+'\n'+(e.message||e)+'\n기존 이미지 파일과 로컬 데이터는 삭제하지 않았어. 완료한 작업의 재개 정보가 있으면 재연결 후 다시 저장할 때 재사용해.','err');
    }finally{
      counts.limits=rgNetStats.limits;
      rgNetStats=null;
      rgLsSet('rg_drive_image_check_v1',{at:new Date().toISOString(),result,counts});
      checkpoint?.close();
      if(commit)await commit.release();
      if(trackingProgress&&trackingWindow.onResultGalleryTrackingProgress===trackingProgress)trackingWindow.onResultGalleryTrackingProgress=previousProgress;
      if(storageProgress&&trackingWindow.onResultGalleryStorageProgress===storageProgress)trackingWindow.onResultGalleryStorageProgress=previousStorageProgress;
      rgDriveUploading=false;
      try{window.rgDriveSaveBusy=false;if(typeof window.onResultGalleryDriveSaveEnd==='function')window.onResultGalleryDriveSaveEnd();}catch(_){}
    }
  }

  async function applyDriveStateRG(slot,opts){
    const isData=typeof rgIsDataUrl==='function'?rgIsDataUrl:v=>{if(typeof v!=='string')return false;let i=v.indexOf(','),n=0,p=0;if(i<13||!/^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[a-z0-9.+-]+=[^;,]+)*;base64$/i.test(v.slice(0,i)))return false;while(++i<v.length){const c=v.charCodeAt(i);if(c===32||c===9||c===10||c===13)continue;n++;if(c===61){if(++p>2)return false}else if(p||!(c>=65&&c<=90||c>=97&&c<=122||c>=48&&c<=57||c===43||c===47))return false}return n>=4&&n%4===0};
    const hasAny=v=>v!=null&&v!=='',hasRawHash=v=>hasAny(v)&&!(typeof v==='string'&&!v.trim()),norm64=v=>typeof v==='string'&&/^[a-f0-9]{64}$/i.test(v)?v.toLowerCase():'';
    const hasConflict=img=>{if(!img||typeof img!=='object')return false;const tk=norm64(img.thumbKey),rh=norm64(img.rgThumbHash);return !!(img.rgHashConflict||(img.thumbStripped!==undefined&&typeof img.thumbStripped!=='boolean')||(hasAny(img.thumb)&&!isData(img.thumb))||(hasRawHash(img.thumbKey)&&!tk)||(hasRawHash(img.rgThumbHash)&&!rh)||(tk&&rh&&tk!==rh))};
    if(rgDriveUploading||rgDriveRecovering||rgDriveRestoring)throw new Error("진행 중인 Drive 작업이 끝나고 다시 시도해줘.");
    rgDriveRestoring=true;
    try{window.rgDriveSaveBusy=true;}catch(_){}
    try{
    const startItemsRef=state.items;
    const fastHash64=str=>{
      let h1=0x811c9dc5,h2=0x01000193;
      for(let i=0;i<str.length;i++){
        const c=str.charCodeAt(i);
        h1=Math.imul(h1^c,0x01000193)>>>0;
        h2=Math.imul(h2^((c<<3)^i),0x85ebca6b)>>>0;
      }
      return h1.toString(16).padStart(8,'0')+h2.toString(16).padStart(8,'0');
    };
    const digestList=list=>{
      try{
        const s=JSON.stringify(Array.isArray(list)?list:[],(k,v)=>typeof v==='string'&&v.length>256?'#s:'+v.length+':'+fastHash64(v):v);
        return s.length+':'+fastHash64(s);
      }catch(_){return '';}
    };
    const startItemsSig=digestList(state.items);
    const readRgRevSafe=()=>{try{return typeof localStorage!=='undefined'?(localStorage.getItem('result_gallery_rev_v1')||''):'';}catch(_){return '';}};
    const startRev=(opts&&Object.prototype.hasOwnProperty.call(opts,'expectedStartRev'))?opts.expectedStartRev:readRgRevSafe();
    if(readRgRevSafe()!==startRev)throw new Error('Drive 복원 확인 중 다른 탭에서 갤러리가 변경돼 덮어쓰기를 중단했어. 새로고침 후 다시 확인해줘.');
    rgDriveDiag('drive.restore.start',{cards:Number(slot?.itemCount)||0});
    const items=(slot&&Array.isArray(slot.items))?slot.items:[];
    // 복원 전, 현재 로컬 항목에서 id -> {thumb, 보조 thumb 맵, sig}를 만든다.
    // 슬롯의 imageSig와 로컬 sig가 같으면 Drive에서 다시 받지 않고 로컬 이미지를 재사용한다.
    const localMap={};
    const curItems=(state&&Array.isArray(state.items))?state.items:[];
    curItems.forEach(li=>{
      if(!li||!li.id||[li,...(Array.isArray(li.subs)?li.subs:[])].some(hasConflict))return;
      const subT=Object.create(null);
      // 값은 썸네일 글자 또는 {k:저장소 주소}(카드에 글자가 없을 때)
      let unkeyedVisualSubCount=0, dupVisualSubId=false;
      (Array.isArray(li.subs)?li.subs:[]).forEach(s=>{
        if(!s||!(s.thumb||rgImgKey(s)))return;
        const sid=rgNormSubId(s.id);
        if(!sid){unkeyedVisualSubCount++;return;}
        if(sid in subT){dupVisualSubId=true;return;}
        subT[sid]=s.thumb||{k:rgImgKey(s)};
      });
      localMap[li.id]={thumb:li.thumb||(rgImgKey(li)?{k:rgImgKey(li)}:''), subThumbs:subT, unkeyedVisualSubCount, dupVisualSubId, imageSource:li};
    });

    // 항목의 껍데기 subs에 thumb 맵(id→dataUrl)을 입힌다.
    // 원래 이미지가 없던 카드/보조(expectVisual=false)에는 thumbStripped=false를 유지해 이후 Drive 저장이 차단되지 않게 한다.
    const countInlineUnkeyedSubs=targetItem=>(Array.isArray(targetItem?.subs)?targetItem.subs:[]).filter(s=>s&&!rgNormSubId(s.id)&&typeof s.thumb==='string'&&s.thumb.length>0).length;
    const countUnkeyedEmptySubs=targetItem=>(Array.isArray(targetItem?.subs)?targetItem.subs:[]).filter(s=>s&&!rgNormSubId(s.id)&&!(typeof s.thumb==='string'&&s.thumb.length>0)&&!rgDeclaredThumbKey(s)&&s.thumbStripped!==true).length;
    const assertUniqueItemSubIds=targetItem=>{
      if(!Array.isArray(targetItem?.subs))return;
      const seen=new Set();
      for(const s of targetItem.subs){
        if(!s||typeof s!=='object')continue;
        if('id' in s&&s.id!==undefined&&s.id!==null&&typeof s.id!=='string'&&!(typeof s.id==='number'&&Number.isFinite(s.id))){
          throw new Error('백업 카드의 보조 이미지 ID 형식이 올바르지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        }
        const sid=rgNormSubId(s.id);
        if(!sid)continue;
        if(seen.has(sid))throw new Error('백업 카드에 중복된 보조 이미지 ID가 있어 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        seen.add(sid);
      }
    };
    const verifySubMapApplied=(targetItem,subMap)=>{
      assertUniqueItemSubIds(targetItem);
      const mapKeys=Object.keys(subMap||{}).filter(k=>!!subMap[k]);
      if(!mapKeys.length)return;
      const itemSubIds=new Set((Array.isArray(targetItem.subs)?targetItem.subs:[]).map(s=>rgNormSubId(s?.id)).filter(Boolean));
      const missingKey=mapKeys.find(sid=>!itemSubIds.has(String(sid)));
      if(missingKey!==undefined)throw new Error('백업의 보조 이미지 ID가 카드 정보와 일치하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
    };
    const ensureVisualSubIds=targetItem=>{
      if(!Array.isArray(targetItem?.subs))return;
      const used=new Set(targetItem.subs.map(s=>rgNormSubId(s?.id)).filter(Boolean));
      targetItem.subs.forEach((s,si)=>{
        if(!s||typeof s!=='object')return;
        const sid=rgNormSubId(s.id);
        if(sid){s.id=sid;return;}
        if(s.thumb||s.thumbKey||s.thumbStripped){
          let nid='sub_leg_'+si;
          while(used.has(nid))nid+='_';
          s.id=nid;
          used.add(nid);
        }else if('id' in s&&s.id!==undefined){
          delete s.id;
        }
      });
    };
    const rgHex64=v=>typeof v==='string'&&/^[a-fA-F0-9]{64}$/.test(v)?v.toLowerCase():'';
    // 한 카드 안에서만 같은 문자열의 SHA-256을 재사용한다. 저장소 전체를 복제하지 않는다.
    const cardHashes=new Map();
    const restoreDigest=async value=>{
      if(!cardHashes.has(value))cardHashes.set(value,await rgSha256(value));
      return cardHashes.get(value);
    };
    const assertOneExpectedHash=async (obj,val,label)=>{
      const exp=[...new Set([obj?.thumbKey,obj?.rgThumbHash].map(rgHex64).filter(Boolean))];
      if(exp.length>1)throw new Error(label+'의 이미지 검증 해시(thumbKey/rgThumbHash)가 서로 일치하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
      if(exp.length!==1)return;
      if(typeof val==='string'&&val){
        const actual=rgHex64(await restoreDigest(val));
        if(actual!==exp[0])throw new Error(label+'가 카드의 기존 이미지 해시(thumbKey/rgThumbHash)와 일치하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
      }else if(val&&val.k){
        if(rgHex64(val.k)!==exp[0])throw new Error(label+'의 저장소 해시가 카드의 기존 이미지 해시와 일치하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
      }else throw new Error(label+'의 기대 이미지 해시(thumbKey/rgThumbHash)가 선언돼 있지만 실제 이미지 데이터가 누락돼 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
    };
    const assertCardExpectedHashes=async (targetItem,mainVal,subMap,preserveInline,fallbackSubKeys)=>{
      await assertOneExpectedHash(targetItem,mainVal,'대표 이미지');
      const subs=Array.isArray(targetItem?.subs)?targetItem.subs:[];
      for(let si=0;si<subs.length;si++){
        const s=subs[si];
        if(!s||typeof s!=='object')continue;
        const sid=rgNormSubId(s.id);
        const mapped=sid&&subMap?subMap[sid]:'';
        const inlineSub=(preserveInline&&typeof s.thumb==='string'&&s.thumb)?s.thumb:'';
        const fallbackKey=(Array.isArray(fallbackSubKeys)&&fallbackSubKeys[si])?fallbackSubKeys[si]:'';
        const val=inlineSub||mapped||fallbackKey;
        await assertOneExpectedHash(s,val,'보조 이미지');
      }
    };
    function dressItem(item, mainThumb, subThumbMap, markEmptyStripped=false, preserveInline=false, fallbackSubKeys=null){
      let miss=0;
      // v: 썸네일 글자 → 카드에 넣음 / {k:주소} → 글자 없이 주소로 연결 / 없음 → 상태 반영
      const put=(o,v)=>{
        if(typeof v==='string'&&v){ o.thumb=v; o.thumbStripped=false; return 0; }
        if(v&&v.k){ delete o.thumb; o.thumbKey=v.k; o.thumbStripped=false; return 0; }
        delete o.thumb; delete o.thumbKey;
        o.thumbStripped=!!markEmptyStripped;
        return markEmptyStripped?1:0;
      };
      miss+=put(item,mainThumb);
      item.subs=(Array.isArray(item.subs)?item.subs:[]).map((s,si)=>{
        const sub=Object.assign({},s);
        const sid=rgNormSubId(sub.id);
        if(sid)sub.id=sid;
        const mapped=sid?subThumbMap[sid]:'';
        // 비분리 카드(preserveInline)에서는 기존 인라인 보조 썸네일을 과거 이미지 파일보다 우선 보존한다.
        const inlineSub=(preserveInline&&typeof sub.thumb==='string'&&sub.thumb)?sub.thumb:'';
        const fallbackKey=(Array.isArray(fallbackSubKeys)&&fallbackSubKeys[si])?fallbackSubKeys[si]:'';
        const val=inlineSub||mapped||fallbackKey;
        miss+=put(sub,val);
        return sub;
      });
      ensureVisualSubIds(item);
      return miss;
    }

    let missing=0, reused=0, fetched=0, idx=0;
    let total=items.length;
    const rebuilt=[];
    // 1차: 카드를 하나씩 처리한다. 로컬 이미지 재사용이 가능하면 바로 채우고, 다운로드가 필요한 카드는 2차로 미룬다.
    // (스트리밍 복원 중 이미지 다운로드 때문에 백업 파일 연결이 오래 멈추지 않게 한다.)
    const pending=[];
    const clearImageFields=item=>{delete item.imagesStripped; delete item.imageSig; delete item.imageFileId; delete item.imageUploadError; delete item.imageHadVisual; delete item.rgImageFormatVer; delete item.rgImageOwnerProof;};
    const verifiedKeys=new Set();
    async function verifyThumbKeyInStore(k){
      if(!k)return false;
      if(verifiedKeys.has(k))return true;
      // 현재 갤러리는 존재 확인과 실제 바이트 SHA-256 검증을 한 번에 수행한다.
      if(typeof window!=='undefined'&&typeof window.rgVerifiedThumbExists==='function'){
        if(!await window.rgVerifiedThumbExists(k))return false;
      }else{
        if(!await rgImgData({key:k}))return false;
        if(typeof window!=='undefined'&&typeof window.rgThumbKeyExists==='function'&&!await window.rgThumbKeyExists(k))return false;
      }
      verifiedKeys.add(k);
      return true;
    }
    async function resolveThumbs(item,main,subT,preserveInline){
      let finalMainThumb=main;
      if(!main){
        const declMainKey=rgDeclaredThumbKey(item);
        if(declMainKey){
          if(!await verifyThumbKeyInStore(declMainKey))throw new Error('대표 이미지의 썸네일 저장소 데이터와 원격 이미지가 모두 없어 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
          finalMainThumb={k:declMainKey};
        }else if(item.thumbStripped===true){
          throw new Error('백업의 분리된 대표 이미지를 원격 파일에서 찾지 못해 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        }
      }
      const fallbackSubKeys=[];
      let hasVerifiedSubFallback=false;
      const subs=Array.isArray(item.subs)?item.subs:[];
      for(let si=0;si<subs.length;si++){
        const s=subs[si];
        if(!s)continue;
        const subHasInline=preserveInline&&typeof s.thumb==='string'&&s.thumb.length>0;
        const sid=rgNormSubId(s.id);
        const subHasRemote=!!(sid&&subT[sid]);
        if(subHasInline||subHasRemote)continue;
        const declSubKey=rgDeclaredThumbKey(s);
        if(declSubKey){
          if(!await verifyThumbKeyInStore(declSubKey))throw new Error('보조 이미지의 썸네일 저장소 데이터와 원격 이미지가 모두 없어 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
          fallbackSubKeys[si]={k:declSubKey};
          hasVerifiedSubFallback=true;
        }else if(s.thumbStripped===true){
          throw new Error('백업의 분리된 보조 이미지를 원격 파일에서 찾지 못해 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        }
      }
      return {finalMainThumb,fallbackSubKeys,hasVerifiedSubFallback};
    }
    async function localEntryHasAllThumbData(loc){
      const src=loc?.imageSource;
      if(!src||[src,...(Array.isArray(src.subs)?src.subs:[])].some(hasConflict))return false;
      const checkVal=async v=>{
        if(typeof v==='string')return isData(v);
        if(v&&v.k){
          // 실제 DB 존재뿐 아니라 내용 SHA-256 해시가 key(v.k)와 정확히 일치해야 로컬 재사용 허용
          return verifyThumbKeyInStore(v.k);
        }
        return false;
      };
      if(loc.thumb!==''&&!await checkVal(loc.thumb))return false;
      for(const sv of Object.values(loc.subThumbs||{})){
        if(!await checkVal(sv))return false;
      }
      return true;
    }
    const hasCompleteInlineRg=x=>!!(x&&typeof x.thumb==='string'&&x.thumb.length>0&&(!Array.isArray(x.subs)||x.subs.every(s=>!s||(typeof s.thumb==='string'&&s.thumb.length>0))));
    const RG_EMPTY_SHA256='sha256:d45246537c66f2241817fbb95efdbfdd48ef0ff6067e1e79a6378b490a1ad5d1';
    const seenCardIds=new Set();
    const normCardId=typeof rgNormCardId==='function'?rgNormCardId:(id=>typeof id==='string'?(id.trim()?id:''):(typeof id==='number'&&Number.isFinite(id)?String(id):''));
    async function handle(src){
      cardHashes.clear();
      if(!src||typeof src!=='object'||Array.isArray(src))throw new Error('백업 카드 형식이 올바르지 않아.');
      const cid=normCardId(src.id);
      if(!cid)throw new Error('백업 카드 ID 형식이 올바르지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
      if(seenCardIds.has(cid))throw new Error('백업에 중복된 카드 ID가 있어 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
      seenCardIds.add(cid);
      if(src.subs!==undefined){
        const subs=src.subs;
        if(!Array.isArray(subs))throw new Error('백업 카드의 보조 이미지(subs) 형식이 손상돼 복원을 중단했어.');
        for(let i=0;i<subs.length;i++){
          const sb=subs[i];
          if(!Object.prototype.hasOwnProperty.call(subs,i)||!sb||typeof sb!=='object'||Array.isArray(sb))throw new Error('백업 카드의 보조 이미지(subs) 형식이 손상돼 복원을 중단했어.');
        }
      }
      idx++;
      const item=Object.assign({},src);
      if(typeof item.id==='number')item.id=cid;
      if('imageFileId' in item&&item.imageFileId!==undefined&&item.imageFileId!==null&&item.imageFileId!==''&&(typeof item.imageFileId!=='string'||!item.imageFileId.trim()))throw new Error('백업 카드의 이미지 파일 ID 형식이 올바르지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
      if(typeof item.imageFileId==='string')item.imageFileId=item.imageFileId.trim();
      assertUniqueItemSubIds(item);
      for(const img of [item,...(Array.isArray(item.subs)?item.subs:[])]){if(!img||typeof img!=='object')continue;if(img.rgHashConflict)throw new Error('백업 카드에 해시 충돌 표시가 있어 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        if(img.thumbStripped!==undefined&&typeof img.thumbStripped!=='boolean')throw new Error('백업 카드의 분리 표시(thumbStripped) 형식이 올바르지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        if(hasAny(img.thumb)&&!isData(img.thumb))throw new Error('백업 카드의 인라인 이미지 형식이 올바르지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        const tk=norm64(img.thumbKey),rh=norm64(img.rgThumbHash);
        if((hasRawHash(img.thumbKey)&&!tk)||(hasRawHash(img.rgThumbHash)&&!rh))throw new Error('백업 카드의 이미지 검증 해시 형식이 올바르지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        if(tk&&rh&&tk!==rh)throw new Error('백업 카드의 이미지 검증 해시(thumbKey/rgThumbHash)가 서로 일치하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');}
      const sigStr=typeof item.imageSig==='string'?item.imageSig.trim():'';
      const sigIsEmpty=sigStr===RG_EMPTY_SHA256||sigStr==='m:0|'||/^m:0(\|[^|]*:0)*$/.test(sigStr);
      const sigIndicatesVisual=!!sigStr&&!sigIsEmpty;
      const hasInlineVisual=hasCompleteInlineRg(item);
      const localKeys=!item.imageFileId&&(rgDeclaredThumbKey(item)||(Array.isArray(item.subs)&&item.subs.some(s=>rgDeclaredThumbKey(s))));
      const hasStrippedFlag=item.thumbStripped===true||(Array.isArray(item.subs)&&item.subs.some(s=>s&&s.thumbStripped===true));
      if(localKeys||item.imagesStripped||hasStrippedFlag||(!hasInlineVisual&&(item.imageFileId||item.imageHadVisual===true||item.imageUploadError===true||sigIndicatesVisual))){
        const explicitlyNoVisual=item.imageHadVisual===false||sigIsEmpty;
        const hadVisual=!!item.imageHadVisual||!!item.imageFileId||!!item.imageUploadError||sigIndicatesVisual||(item.imagesStripped===true&&!explicitlyNoVisual);
        const local=item.imageFileId&&localMap[item.id];
        const inlineUnkeyedCount=!item.imagesStripped?countInlineUnkeyedSubs(item):0;
        const canReuseLocalSubs=local&&!local.dupVisualSubId&&(local.unkeyedVisualSubCount===0||(!item.imagesStripped&&inlineUnkeyedCount>=local.unkeyedVisualSubCount));
        if(!item.imageFileId){
          if(hadVisual&&(!localKeys||item.imageUploadError||sigIndicatesVisual))throw new Error('백업의 이미지 참조가 누락돼 있어 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
          const preserveInline=!item.imagesStripped;
          const subT=Object.create(null);
          const {finalMainThumb,fallbackSubKeys}=await resolveThumbs(item,preserveInline&&typeof item.thumb==='string'?item.thumb:'',subT,preserveInline);
          await assertCardExpectedHashes(item,finalMainThumb,subT,preserveInline,fallbackSubKeys);
          dressItem(item,finalMainThumb,subT,false,preserveInline,fallbackSubKeys);
          if(!item.thumb&&!item.thumbKey)item.thumb='';
          clearImageFields(item);
        }else if(canReuseLocalSubs && String(item.imageSig||'').startsWith('sha256:') && (await rgStrongImageSig(local.imageSource,restoreDigest))===item.imageSig && await localEntryHasAllThumbData(local)){
          // 로컬에 동일 구성 이미지가 실제로 존재함 → 다운로드 생략, 로컬 것 재사용 (비분리 카드의 인라인 이미지 우선 보존)
          const preserveInline=!item.imagesStripped;
          const reusedMain=(preserveInline&&typeof item.thumb==='string'&&item.thumb)?item.thumb:local.thumb;
          verifySubMapApplied(item,local.subThumbs);
          const {finalMainThumb,fallbackSubKeys}=await resolveThumbs(item,reusedMain,local.subThumbs,preserveInline);
          await assertCardExpectedHashes(item,finalMainThumb,local.subThumbs,preserveInline,fallbackSubKeys);
          dressItem(item,finalMainThumb,local.subThumbs,false,preserveInline,fallbackSubKeys); reused++;
          clearImageFields(item);
        }else{
          pending.push({item,title:src&&src.title});
        }
      }else{
        // 비분리 구형 카드가 완전한 인라인 이미지를 이미 보유한 경우 과거 imageFileId 잔재만 정리하고 인라인을 그대로 보존한다.
        await assertCardExpectedHashes(item,item.thumb,null,true,null);
        if(item.imageFileId)clearImageFields(item);
        if(Array.isArray(item.subs))item.subs=item.subs.map(sb=>({...sb}));
        ensureVisualSubIds(item);
      }
      rebuilt.push(item);
      if(idx%64===0||idx===total)setStatus(`불러오는 중 (${idx}/${total||'?'})\n로컬 재사용 ${reused} · 다운로드 대기 ${pending.length}`,'loading');
    }
    let collectionCatalog=slot?.collections||[];
    if(typeof slot?.rgStreamItems==='function'){total=Number(slot.itemCount)||0;const metadata=await slot.rgStreamItems(handle);collectionCatalog=metadata?.collections||collectionCatalog;}
    else{
      if(!Array.isArray(slot?.items))throw new Error('Result Gallery 백업에 items 목록이 없어 복원을 중단했어.');
      for(const src of items)await handle(src);
    }
    // 2차: 미뤄둔 이미지 다운로드. 하나라도 실패하면 로컬 데이터를 바꾸지 않고 중단한다.
    // 내려받은 썸네일은 갤러리 썸네일 저장소에도 기록한다(5단계 모드면 카드에서는 빼고 주소만 남김).
    const absorb=typeof rgThumbAbsorber==='function'?await rgThumbAbsorber({expectedStartRev:startRev}):null;
    await restoreDriveImages(pending,'rg',async({item},imgData)=>{
      cardHashes.clear();
      try{
        if(!imgData||typeof imgData!=='object'||Array.isArray(imgData))throw new Error('이미지 파일 형식이 올바르지 않아.');
        if(imgData.kind!=null&&imgData.kind!=='result-gallery-item-images')throw new Error('Result Gallery 이미지 파일이 아니야.');
        if(imgData.itemId!=null&&String(imgData.itemId)!==String(item.id))throw new Error('다른 카드의 이미지 파일이 연결돼 있어.');
        if('thumb' in imgData&&imgData.thumb!==undefined&&imgData.thumb!==''&&!isData(imgData.thumb))throw new Error('대표 이미지 형식이 올바르지 않아.');
        if('subs' in imgData&&imgData.subs!==undefined&&!Array.isArray(imgData.subs))throw new Error('보조 이미지 형식이 올바르지 않아.');
        if(Array.isArray(imgData.subs)){
          for(const s of imgData.subs){
            if(!s||typeof s!=='object'||Array.isArray(s))throw new Error('보조 이미지 항목 형식이 올바르지 않아.');
            if('id' in s&&s.id!==undefined&&s.id!==null&&typeof s.id!=='string'&&!(typeof s.id==='number'&&Number.isFinite(s.id)))throw new Error('보조 이미지 ID 형식이 올바르지 않아.');
            if('thumb' in s&&s.thumb!==undefined&&s.thumb!==''&&!isData(s.thumb))throw new Error('보조 이미지 데이터 형식이 올바르지 않아.');
          }
        }
        if(String(item.imageSig||'').startsWith('sha256:')){
          if((await rgStrongImageSig(imgData,restoreDigest))!==item.imageSig)throw new Error('백업 이미지의 내용 검증에 실패했어.');
        }else if(String(item.imageSig||'').startsWith('m:')){
          if(rgItemImageSig(imgData)!==item.imageSig)throw new Error('구형 백업 이미지의 시그니처가 일치하지 않아.');
        }
        const subT=Object.create(null);
        let downloadedUnkeyedVisualSubs=0;
        for(const s of imgData.subs||[]){
          if(!s.thumb)continue;
          const sid=rgNormSubId(s.id);
          if(!sid){
            downloadedUnkeyedVisualSubs++;
            continue;
          }
          if(sid in subT)throw new Error('보조 이미지 ID가 중복돼 복원을 중단했어.');
          subT[sid]=s.thumb;
        }
        const inlineUnkeyedCount=!item.imagesStripped?countInlineUnkeyedSubs(item):0;
        if(downloadedUnkeyedVisualSubs>0&&(item.imagesStripped||inlineUnkeyedCount<downloadedUnkeyedVisualSubs))throw new Error('보조 이미지 ID가 누락돼 복원을 중단했어.');
        const localForItem=localMap[item.id];
        const unkeyedEmptySubCount=countUnkeyedEmptySubs(item);
        if(unkeyedEmptySubCount>0&&localForItem&&localForItem.unkeyedVisualSubCount>0&&(item.imagesStripped||inlineUnkeyedCount<localForItem.unkeyedVisualSubCount)){
          throw new Error('로컬의 무-ID 보조 이미지가 백업과 연결되지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        }
        verifySubMapApplied(item,subT);
        const preserveInline=!item.imagesStripped;
        const hasInlineMain=preserveInline&&typeof item.thumb==='string'&&item.thumb.length>0;
        const hasInlineVisualSub=preserveInline&&(Array.isArray(item.subs)?item.subs:[]).some(s=>s&&typeof s.thumb==='string'&&s.thumb.length>0);
        const itemSubIds=new Set((Array.isArray(item.subs)?item.subs:[]).map(s=>rgNormSubId(s?.id)).filter(Boolean));
        const matchedDownloadedSub=Object.keys(subT).some(sid=>itemSubIds.has(String(sid)));
        const {finalMainThumb,fallbackSubKeys,hasVerifiedSubFallback}=await resolveThumbs(item,hasInlineMain?item.thumb:(imgData.thumb||''),subT,preserveInline);
        const hasAppliedVisual=!!(finalMainThumb&&finalMainThumb.k)||hasVerifiedSubFallback||!!imgData.thumb||matchedDownloadedSub||hasInlineMain||hasInlineVisualSub;
        if(!hasAppliedVisual)throw new Error('다운로드한 이미지 파일에 현재 카드와 일치하는 이미지 데이터가 없어 복원을 중단했어.');
        await assertCardExpectedHashes(item,finalMainThumb,subT,preserveInline,fallbackSubKeys);
        dressItem(item, finalMainThumb, subT, false, preserveInline, fallbackSubKeys); fetched++;
        if(absorb)await absorb.add(item);
      }catch(e){ throw new Error('이미지 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어: '+(e.message||e)); }
      clearImageFields(item);
    },(p,i,n,resumed)=>setStatus('이미지 불러오는 중 ('+(i+1)+'/'+n+')\n로컬 재사용 '+reused+' · 이어받기 '+resumed+' · 다운로드 '+(i-resumed)+'\n'+String(p.title||'제목 없음').slice(0,40),'loading'));
    const flushThumbs=absorb?.flushLocked;
    if(state.items!==startItemsRef||digestList(state.items)!==startItemsSig||readRgRevSafe()!==startRev)
      throw new Error('Drive 복원 도중 로컬 RG 데이터가 변경돼 덮어쓰기를 중단했어. 변경 내용을 확인한 뒤 다시 복원해줘.');
    if(absorb&&!flushThumbs){
      await absorb.flush();
      if(state.items!==startItemsRef||digestList(state.items)!==startItemsSig||readRgRevSafe()!==startRev)
        throw new Error('로컬 RG 데이터가 변경돼 복원을 중단했어.');
    }
    const prevItems=state.items, prevCollections=state.collections, prevColTarget=state.collectionTarget, prevColFilter=state.collectionFilter, prevSelectedId=state.selectedId;
    const UI_STR_KEYS=['query','status','sort','scoreFilter','imgCountFilter','view'];
    const UI_ARR_KEYS=['tagFilter','loraFilter','genFilter','naiVerFilter','artistPairsIgnored','artistManual','mergePairsIgnored','expandedIds'];
    const prevUiSnapshot=[...UI_STR_KEYS,...UI_ARR_KEYS,'favOnly','artistAliases'].map(k=>[k,Object.prototype.hasOwnProperty.call(state,k),state[k]]);
    try{
      if(typeof rgPlanCollectionImport==='function'){state.collections=rgPlanCollectionImport(collectionCatalog,rebuilt,false);state.collectionTarget='';state.collectionFilter='';}
      state.items=rebuilt;
      if(!state.view) state.view='default';
      if(!Array.isArray(state.tagFilter)) state.tagFilter=[];
      if(!Array.isArray(state.loraFilter)) state.loraFilter=[];
      if(!Array.isArray(state.expandedIds)) state.expandedIds=[];
      const ui=slot?.uiMeta;
      if(ui&&typeof ui==='object'){
        for(const k of UI_STR_KEYS)if(typeof ui[k]==='string')state[k]=ui[k];
        if('favOnly' in ui)state.favOnly=!!ui.favOnly;
        for(const k of UI_ARR_KEYS)if(Array.isArray(ui[k]))state[k]=ui[k].slice();
        if(ui.artistAliases&&typeof ui.artistAliases==='object'&&!Array.isArray(ui.artistAliases))state.artistAliases=Object.assign({},ui.artistAliases);
      }
      state.selectedId=state.items[0]?.id||null;
      if(typeof saveResultGalleryToIndexedDBNow==='function') await saveResultGalleryToIndexedDBNow({force:true, expectedStartRev:startRev,flushThumbs:flushThumbs?()=>{
        if(state.items!==rebuilt||digestList(startItemsRef)!==startItemsSig)throw new Error('로컬 RG 데이터가 변경돼 복원을 중단했어.');
        return flushThumbs();
      }:undefined});
      else if(typeof save==='function') save();
      rgDriveDiag('drive.restore.end',{cards:rebuilt.length,skipped:reused,uploaded:fetched});
    }catch(commitErr){
      if(commitErr?.rgIdbCommitted){try{render();}catch(_){}throw commitErr;}
      state.items=prevItems; state.collections=prevCollections; state.collectionTarget=prevColTarget; state.collectionFilter=prevColFilter; state.selectedId=prevSelectedId;
      for(const [k,had,value] of prevUiSnapshot){
        if(had)state[k]=value;
        else delete state[k];
      }
      try{if(typeof render==='function')render();}catch(_){}
      throw commitErr;
    }
    try{if(typeof render==='function') render();}catch(renderErr){
      console.error('RG Drive 복원 후 렌더 오류:',renderErr);
      setStatus('Drive 복원 저장은 완료했지만 화면 갱신에 실패했어. 새로고침해줘: '+(renderErr.message||renderErr),'err');
      return;
    }
    if(reused||fetched) safeToast(`☁️ 복원: 로컬 재사용 ${reused} · 새로 받음 ${fetched}`);
    if(missing>0) safeToast(`⚠ 이미지 파일 ${missing}개를 못 찾아 해당 항목은 ☁ 껍데기로 복원했어. 원본 PNG를 드롭하면 자동으로 채워져.`);
    }finally{
      rgDriveRestoring=false;
      try{window.rgDriveSaveBusy=false;if(typeof window.onResultGalleryDriveSaveEnd==='function')window.onResultGalleryDriveSaveEnd();}catch(_){}
    }
  }
  // ===== /Result Gallery 전용 =====

  function dedupeLoraCardsForState(list){
    if(typeof dedupeCards==='function')return dedupeCards(list);
    const seen=new Set();
    return list.map((raw,i)=>{
      const c=typeof normalizeCard==='function'?normalizeCard({...raw}):{...raw};
      if(!c.id||seen.has(c.id)){
        c.id='lora_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,8)+'_'+i;
        while(seen.has(c.id))c.id+='_';
      }
      seen.add(c.id);
      return c;
    });
  }
  function dedupeCdIdeaDriveState(st){
    if(typeof validateCdIdeaState==='function'){
      const v=validateCdIdeaState(st);
      if(!v)throw new Error('CD Idea 백업의 tabs/cards 구조가 올바르지 않아 복원을 중단했어.');
      return v;
    }
    const unique=(id,seen)=>{
      if(!id||seen.has(id)){
        id='cd_'+Date.now().toString(36)+'_'+seen.size;
        while(seen.has(id))id+='_';
      }
      seen.add(id);
      return id;
    };
    const seenTabIds=new Set();
    const tabs=st.tabs.map(t=>{
      const seenCardIds=new Set();
      const cards=t.cards.map(c=>({...c,id:unique(c.id,seenCardIds)}));
      return {...t,id:unique(t.id,seenTabIds),cards};
    });
    return {...st,tabs,activeTabId:seenTabIds.has(st.activeTabId)?st.activeTabId:tabs[0].id};
  }
  function isValidLoraCard(c){
  const obj=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
  const str=x=>typeof x==='string', mixed=x=>str(x)||Number.isFinite(x);
  const check=(o,keys,test=str)=>keys.split(' ').every(k=>o[k]===undefined||test(o[k]));
  return obj(c)&&(Array.isArray(c.images)||'id title fileName triggerWord baseModel notes representativeImage'.split(' ').some(k=>str(c[k])))&&
    check(c,'id title status purpose fileName metaError baseModel captionMethod triggerWord optimizer scheduler networkType testPrompt resultReview recommendedWeight nextExperiment notes coverImageId representativeImage representativeImageName imageMatchedAt imageSig imageFileId imageStamp')&&
    check(c,'createdAt updatedAt uploadedAt datasetCount resolution repeat epoch totalSteps batchSize learningRate textEncoderLR unetLR rankDim alpha weightDecay fileSize imageIndex',mixed)&&
    check(c,'fav collapsed metaRead imagesStripped imageHadVisual',x=>typeof x==='boolean')&&
    (c.imageMeta===undefined||(Array.isArray(c.imageMeta)&&c.imageMeta.every(m=>obj(m)&&check(m,'id name fileName')&&check(m,'addedAt',mixed))))&&
    (c.imageUploadError===undefined||typeof c.imageUploadError==='boolean')&&
    (c.imageFileId||c.representativeImage||(Array.isArray(c.images)&&c.images.some(im=>obj(im)&&['dataUrl','src','url','thumb'].some(k=>str(im[k])&&im[k].length>0)))||
      (!(c.imageMeta&&c.imageMeta.length)&&!(typeof loraSigHasImages==='function'?loraSigHasImages(c.imageSig):str(c.imageSig)&&c.imageSig.trim()!==''&&c.imageSig!=='v2:'&&c.imageSig!=='v1:')&&!c.imageHadVisual&&!c.imageUploadError&&
       (c.imagesStripped!==true||c.imageMeta?.length===0||c.imageSig==='v2:'||c.imageSig==='v1:')))&&
    (c.images===undefined||(Array.isArray(c.images)&&c.images.every(im=>obj(im)&&['dataUrl','src','url','thumb'].some(k=>typeof im[k]==='string'&&im[k].length>0)&&check(im,'id name fileName dataUrl src url thumb sig')&&check(im,'addedAt',mixed))))&&
    (c.rawMetadata==null||obj(c.rawMetadata));
}
  function isValidCdCard(c){
  const obj=x=>!!x&&typeof x==='object'&&!Array.isArray(x),str=x=>typeof x==='string';
  return obj(c)&&(Array.isArray(c.images)||['id','title','memo','prompt'].some(k=>str(c[k])))&&
    ['id','title','memo','prompt','stage'].every(k=>c[k]===undefined||str(c[k]))&&
    (c.tags===undefined||(Array.isArray(c.tags)&&c.tags.every(str)))&&
    (c.images===undefined||(Array.isArray(c.images)&&c.images.every(im=>str(im)||obj(im))))&&
    ['promptOpen','fav'].every(k=>c[k]===undefined||typeof c[k]==='boolean')&&
    ['x','y'].every(k=>c[k]===undefined||Number.isFinite(c[k]));
}
  function validateIncomingDriveState(incoming){
    if(!incoming||typeof incoming!=='object'||Array.isArray(incoming))throw new Error('Drive 슬롯 데이터 형식이 올바르지 않아.');
    const gname=(typeof GIST_FILE_NAME!=='undefined'&&GIST_FILE_NAME)||'';
    const plainObj=x=>!!(x&&typeof x==='object'&&!Array.isArray(x));
    const strs=(x,keys)=>keys.every(k=>x[k]===undefined||typeof x[k]==='string');
    const list=a=>Array.isArray(a)&&a.every(x=>typeof x==='string');
    const o=incoming;
    if(gname==='archive_data.json'){
      const isFiniteNumOrStr=v=>Number.isFinite(v)||(typeof v==='string'&&v.trim()!==''&&Number.isFinite(Number(v)));
      if((typeof arIsValidSavedState==='function'&&!arIsValidSavedState(o))||!(
        Array.isArray(o.items)&&o.items.every(t=>plainObj(t)&&
          ['id','title','name','raw','preview'].some(k=>typeof t[k]==='string')&&
          strs(t,['id','title','name','ext','category','summary','location','preview','raw'])&&
          (t.tags===undefined||list(t.tags))&&
          ['size','createdAt','updatedAt'].every(k=>t[k]===undefined||isFiniteNumOrStr(t[k]))&&
          !(t.hasRaw===true&&typeof t.raw!=='string')&&['hasRaw','fav'].every(k=>t[k]===undefined||typeof t[k]==='boolean'))&&
        strs(o,['activeCategory','query','sort','rawFilter'])&&(o.selectedId===null||strs(o,['selectedId']))&&
        (o.favOnly===undefined||typeof o.favOnly==='boolean')))throw new Error('Archive 백업 형식 오류');
    }else if(gname==='log_studio_data.json'){
      if(typeof LogSuite!=='undefined'&&typeof LogSuite.normalize==='function')LogSuite.normalize(incoming);
      const e=o.engines;
      if(!(o.schema==='log-studio/v1'?plainObj(o.doc)&&Array.isArray(o.doc.blocks):
        o.schema==='log-studio/v2'&&plainObj(e)&&['dialogue','document'].every(k=>plainObj(e[k])&&plainObj(e[k].storage))))
        throw new Error('Log Studio 백업 형식이 올바르지 않아 복원을 중단했어.');
    }else if(gname==='cd_idea_data.json'){
      if(!Array.isArray(o.tabs)||!o.tabs.length||!o.tabs.every(t=>plainObj(t)&&strs(t,['id','name','color'])&&Array.isArray(t.cards)&&t.cards.every(isValidCdCard))){
        throw new Error('CD Idea 백업의 tabs/cards 구조가 올바르지 않아 복원을 중단했어.');
      }
    }else if(gname==='asset_coder_data.json'){
      if((typeof acIsValidSavedState==='function'&&!acIsValidSavedState(o))||!(
        Array.isArray(o.presets)&&o.presets.length>0&&o.presets.every(p=>plainObj(p)&&typeof p.id==='string'&&p.id.length>0&&typeof p.name==='string'&&p.name.length>0&&typeof p.raw==='string')&&new Set(o.presets.map(p=>p.id)).size===o.presets.length&&
        strs(o,['active'])&&['sel','collapsed','pv','rc'].every(k=>o[k]===undefined||plainObj(o[k]))&&
        (o.webp===undefined||typeof o.webp==='boolean')&&(o.webpQ===undefined||Number.isFinite(o.webpQ))&&
        (!o.pv||(strs(o.pv,['name','sec'])&&(o.pv.has===undefined||plainObj(o.pv.has))))&&
        (!o.rc||strs(o.rc,['bucket','account','local']))))throw new Error('Asset Coder 백업 형식 오류');
    }else if(gname==='emotion_namer_data.json'){
      if((typeof enIsValidSavedState==='function'&&!enIsValidSavedState(o))||!(
        strs(o,['char','situation','suffix'])&&(o.categories===undefined?list(o.presets):
          Array.isArray(o.categories)&&o.categories.length>0&&o.categories.every(c=>plainObj(c)&&list(c.presets)&&strs(c,['name'])&&(c.collapsed===undefined||typeof c.collapsed==='boolean')))))throw new Error('Emotion Namer 백업 형식 오류');
    }else if(gname==='result_gallery_data.json'){
      const isData=typeof rgIsDataUrl==='function'?rgIsDataUrl:v=>{if(typeof v!=='string')return false;let i=v.indexOf(','),n=0,p=0;if(i<13||!/^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[a-z0-9.+-]+=[^;,]+)*;base64$/i.test(v.slice(0,i)))return false;while(++i<v.length){const c=v.charCodeAt(i);if(c===32||c===9||c===10||c===13)continue;n++;if(c===61){if(++p>2)return false}else if(p||!(c>=65&&c<=90||c>=97&&c<=122||c>=48&&c<=57||c===43||c===47))return false}return n>=4&&n%4===0};
    const hasAny=v=>v!=null&&v!=='',hasRawHash=v=>hasAny(v)&&!(typeof v==='string'&&!v.trim()),norm64=v=>typeof v==='string'&&/^[a-f0-9]{64}$/i.test(v)?v.toLowerCase():'';
      if(!Array.isArray(incoming.items)||!incoming.items.every(it=>it&&typeof it==='object'&&!Array.isArray(it)))throw new Error('Result Gallery 백업의 items 구조가 올바르지 않아 복원을 중단했어.');
      const seenCardIds=new Set();
      const normCardId=typeof rgNormCardId==='function'?rgNormCardId:(id=>typeof id==='string'?(id.trim()?id:''):(typeof id==='number'&&Number.isFinite(id)?String(id):''));
      incoming.items.forEach(it=>{
        const cid=normCardId(it.id);
        if(!cid)throw new Error('백업 카드 ID 형식이 올바르지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        if(seenCardIds.has(cid))throw new Error('백업에 중복된 카드 ID가 있어 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        seenCardIds.add(cid);
        if(hasAny(it.imageFileId)&&(typeof it.imageFileId!=='string'||!it.imageFileId.trim()))throw new Error('백업 카드의 이미지 파일 ID 형식이 올바르지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');
        if(it.subs!==undefined){
          if(!Array.isArray(it.subs))throw new Error('백업 카드의 보조 이미지(subs) 형식이 손상돼 복원을 중단했어.');
          for(let i=0;i<it.subs.length;i++){
            if(!Object.prototype.hasOwnProperty.call(it.subs,i)||!plainObj(it.subs[i]))throw new Error('백업 카드의 보조 이미지(subs) 형식이 손상돼 복원을 중단했어.');
          }
        }
        for(const img of [it,...(it.subs||[])]){if(!img||typeof img!=='object')continue;if(img.rgHashConflict)throw new Error('Result Gallery 백업 카드에 해시 충돌 표시가 있어 복원을 중단했어.');
        if(img.thumbStripped!==undefined&&typeof img.thumbStripped!=='boolean')throw new Error('Result Gallery 백업 카드의 분리 표시(thumbStripped) 형식이 올바르지 않아 복원을 중단했어.');
        if(hasAny(img.thumb)&&!isData(img.thumb))throw new Error('Result Gallery 백업의 인라인 이미지 형식이 올바르지 않아 복원을 중단했어.');
        const tk=norm64(img.thumbKey),rh=norm64(img.rgThumbHash);
        if((hasRawHash(img.thumbKey)&&!tk)||(hasRawHash(img.rgThumbHash)&&!rh))throw new Error('Result Gallery 백업의 이미지 해시 형식이 올바르지 않아 복원을 중단했어.');
        if(tk&&rh&&tk!==rh)throw new Error('백업 카드의 이미지 검증 해시(thumbKey/rgThumbHash)가 서로 일치하지 않아 복원을 중단했어. 로컬 데이터는 아직 변경하지 않았어.');}
        });
      incoming.items.forEach(it=>{
        if(typeof it.id==='number')it.id=String(it.id);
        if(!Array.isArray(it.tags))it.tags=[];else it.tags=it.tags.filter(x=>x!=null).map(String);
        if(it.subs===undefined)it.subs=[];
        if(!it.meta||typeof it.meta!=='object'||Array.isArray(it.meta))it.meta={};
      });
    }
  }

  function readCurrentAppRev(){
      try{
        if(typeof localStorage==='undefined'||typeof GIST_FILE_NAME==='undefined')return '';
        if(GIST_FILE_NAME==='lora_lab_data.json')return localStorage.getItem(typeof LORA_REV_KEY==='string'?LORA_REV_KEY:'lora_lab_rev_v1')||'';
        if(GIST_FILE_NAME==='cd_idea_data.json')return localStorage.getItem('cd_idea_rev_v1')||'';
        if(GIST_FILE_NAME==='log_studio_data.json')return localStorage.getItem('workshop_log_studio_rev_v1')||'';
        if(GIST_FILE_NAME==='asset_coder_data.json')return localStorage.getItem('asset_coder_rev_v1')||'';
        if(GIST_FILE_NAME==='emotion_namer_data.json')return localStorage.getItem('emotion_namer_rev_v1')||'';
        if(GIST_FILE_NAME==='archive_data.json')return localStorage.getItem('archive_rev_v1')||'';
        if(GIST_FILE_NAME==='result_gallery_data.json')return localStorage.getItem('result_gallery_rev_v1')||'';
      }catch(_){}
      return '';
    }
  async function applyDriveState(slot,opts){
    const startRev=(opts&&Object.prototype.hasOwnProperty.call(opts,'expectedStartRev'))?opts.expectedStartRev:readCurrentAppRev();
    if(driveRestoreBusy||loraDriveBusy||genericDriveBusy||rgDriveUploading||rgDriveRecovering||rgDriveRestoring){
      throw new Error('진행 중인 Drive 작업이 끝난 뒤 다시 시도해줘.');
    }
    driveRestoreBusy=true;
    try{
    if(!slot||typeof slot!=='object'||Array.isArray(slot))throw new Error('Drive 슬롯 형식이 올바르지 않아.');
    const incoming=slot.state || slot;
    try{
      if(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME==='lora_lab_data.json'){
        const cards=incoming.cards || slot.cards;
        if(!Array.isArray(cards)||cards.some(c=>!isValidLoraCard(c)||(typeof isValidLoraCardInput==='function'&&!isValidLoraCardInput(c)))) throw new Error('LoRA Lab 백업의 cards 구조가 올바르지 않아 복원을 중단했어.');
        // v2 분리형 슬롯(imagesStripped이거나 인라인 이미지 없이 imageFileId만 보유)이면 이미지 파일을 fetch해 재조립하고,
        // 구형 슬롯(dataUrl/src/url/thumb/representativeImage 인라인 보유, imagesStripped 없음)이면 과거 imageFileId 잔재가 있더라도 새 인라인 이미지를 보존한다.
        const hasInlineLora=c=>{
          if(!c||typeof c!=='object')return false;
          if(typeof c.representativeImage==='string'&&c.representativeImage.length>0)return true;
          if(!Array.isArray(c.images))return false;
          return c.images.some(im=>!!(im&&typeof im==='object'&&!Array.isArray(im)&&[im.dataUrl,im.src,im.url,im.thumb].some(v=>typeof v==='string'&&v.length>0)));
        };
        const isSplit=cards.some(c=>c&&(c.imagesStripped||(!hasInlineLora(c)&&(c.imageFileId||c.imageHadVisual===true||c.imageUploadError===true||
          (c.imageMeta!==undefined&&(!Array.isArray(c.imageMeta)||c.imageMeta.length>0))||
          (typeof loraSigHasImages==='function'?loraSigHasImages(c.imageSig):typeof c.imageSig==='string'&&c.imageSig.trim()!==''&&c.imageSig!=='v2:'&&c.imageSig!=='v1:')))));
        if(isSplit){
          await applyDriveStateLoRA({cards},{expectedStartRev:startRev});
          return;
        }
        const prevCards=state.cards, prevSelectedId=state.selectedId, prevSelectMode=state.selectMode;
        try{
          try{if(typeof window!=='undefined')window.loraDriveRestoreBusy=true;}catch(_){}
          state.cards = dedupeLoraCardsForState(cards);
          if(state.selected && typeof state.selected.clear==='function') state.selected.clear();
          state.selectedId=state.cards[0]?.id||null;
          if('selectMode' in state) state.selectMode=false;
          if(typeof saveCardsToIndexedDBNow==='function') await saveCardsToIndexedDBNow({force:true, expectedStartRev:startRev});
          else if(typeof save==='function'){const ok=await save(true);if(ok===false)throw new Error('로컬 저장에 실패했어.');}
          try{if(typeof window!=='undefined')window.loraDriveRestoreBusy=false;}catch(_){}
        }catch(err){
          if(err?.loraIdbCommitted){try{if(typeof render==='function')render();}catch(_){}throw err;}
          state.cards=prevCards; state.selectedId=prevSelectedId;
          if('selectMode' in state) state.selectMode=prevSelectMode;
          try{if(typeof render==='function')render();}catch(_){}
          throw err;
        }finally{
          try{if(typeof window!=='undefined')window.loraDriveRestoreBusy=false;}catch(_){}
        }
        try{if(typeof render==='function') render();}catch(renderErr){
          console.error('LoRA v1 Drive 복원 후 렌더 오류:',renderErr);
          setStatus('Drive 복원 저장은 완료했지만 화면 갱신에 실패했어. 새로고침해줘: '+(renderErr.message||renderErr),'err');
        }
        return;
      }
    }catch(e){if(e?.loraIdbCommitted)throw e;throw new Error('Drive 데이터를 적용하지 못했어: '+(e.message||e));}

    try{
      if(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME==='result_gallery_data.json'){
        if(typeof slot.rgStreamItems==='function'||typeof incoming.rgStreamItems==='function'){
          await applyDriveStateRG(typeof slot.rgStreamItems==='function'?slot:incoming,{expectedStartRev:startRev});
          return;
        }
        const rgItems=(incoming&&incoming.items)||slot.items;
        // v2 분리형 슬롯(imagesStripped이거나 완전한 인라인 없이 imageFileId 보유)이면 이미지 파일을 fetch해 재조립하고,
        // 구형 슬롯(인라인 thumb·subs 통째, imagesStripped 없음)이면 과거 imageFileId 잔재가 있더라도 기존 v1 경로로 인라인·검색설정을 그대로 복원한다.
        const hasCompleteInlineRg=x=>!!(x&&typeof x.thumb==='string'&&x.thumb.length>0&&(!Array.isArray(x.subs)||x.subs.every(s=>!s||(typeof s.thumb==='string'&&s.thumb.length>0))));
        const rgSigVisual=sig=>{
          const s=typeof sig==='string'?sig.trim():'';
          return !!s&&s!=='sha256:d45246537c66f2241817fbb95efdbfdd48ef0ff6067e1e79a6378b490a1ad5d1'&&s!=='m:0|'&&!/^m:0(\|[^|]*:0)*$/.test(s);
        };
        if(Array.isArray(rgItems)&&rgItems.some(x=>x&&(x.imagesStripped||(!hasCompleteInlineRg(x)&&(x.imageFileId||x.imageHadVisual===true||x.imageUploadError===true||rgSigVisual(x.imageSig)))))){
          await applyDriveStateRG({items:rgItems,collections:incoming?.collections||slot.collections||[],uiMeta:incoming},{expectedStartRev:startRev});
          return;
        }
      }
    }catch(e){if(e?.rgIdbCommitted)throw e;throw new Error('Drive 데이터를 적용하지 못했어: '+(e.message||e));}

    const prevState=state;
    try{
      validateIncomingDriveState(incoming);
      const gname=typeof GIST_FILE_NAME==='undefined'?'':GIST_FILE_NAME;
      if(gname==='result_gallery_data.json'&&Array.isArray(incoming?.items)){
        const v1Hex64=v=>typeof v==='string'&&/^[a-fA-F0-9]{64}$/.test(v)?v.toLowerCase():'';
        const verifyV1Key=async img=>{
          const dk=typeof rgDeclaredThumbKey==='function'?rgDeclaredThumbKey(img):v1Hex64(img?.thumbKey);
          if(!dk)return '';
          if(!v1Hex64(dk))throw new Error('이미지 저장소 키가 손상돼 복원을 중단했어.');
          if(!await rgImgData({key:dk}))return '';
          if(typeof window!=='undefined'&&typeof window.rgThumbKeyExists==='function'&&!await window.rgThumbKeyExists(dk))return '';
          return {k:dk};
        };
        const v1AssertOne=async (img,val)=>{
          const exp=[...new Set([img?.thumbKey,img?.rgThumbHash].map(v1Hex64).filter(Boolean))];
          if(!exp.length)return;
          const h=typeof val==='string'&&val?await rgSha256(val):val?.k;
          if(exp.length!==1||v1Hex64(h)!==exp[0])throw new Error('이미지 누락 또는 해시 불일치로 복원을 중단했어.');
        };
        const isData=typeof rgIsDataUrl==='function'?rgIsDataUrl:v=>{if(typeof v!=='string')return false;let i=v.indexOf(','),n=0,p=0;if(i<13||!/^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[a-z0-9.+-]+=[^;,]+)*;base64$/i.test(v.slice(0,i)))return false;while(++i<v.length){const c=v.charCodeAt(i);if(c===32||c===9||c===10||c===13)continue;n++;if(c===61){if(++p>2)return false}else if(p||!(c>=65&&c<=90||c>=97&&c<=122||c>=48&&c<=57||c===43||c===47))return false}return n>=4&&n%4===0};
      const inline=img=>{const t=typeof img?.thumb==='string'&&isData(img.thumb)?img.thumb:'';if(img?.thumb!=null&&img.thumb!==''&&!t)throw new Error('Result Gallery 백업의 인라인 이미지 형식이 올바르지 않아 복원을 중단했어.');return t;};
        for(const it of incoming.items){
          const main=inline(it)||await verifyV1Key(it),fb=[],subs=Array.isArray(it.subs)?it.subs:[];
          if(it.thumbStripped===true&&!main)throw new Error('Result Gallery 백업의 분리된 대표 이미지 참조가 없어 복원을 중단했어.');
          for(let i=0;i<subs.length;i++){
            const t=inline(subs[i]);
            fb.push(t?'':await verifyV1Key(subs[i]));
            const subVal=t||fb[i];
            if(subs[i]&&subs[i].thumbStripped===true&&!subVal)throw new Error('Result Gallery 백업의 분리된 보조 이미지 참조가 없어 복원을 중단했어.');
          }
          if(typeof rgAssertCardExpectedHashes==='function')await rgAssertCardExpectedHashes(it,main,null,true,fb);
          else{
            await v1AssertOne(it,main);
            for(let i=0;i<subs.length;i++)await v1AssertOne(subs[i],inline(subs[i])||fb[i]);
          }
        }
      }
      if(gname==='cd_idea_data.json')state = dedupeCdIdeaDriveState(incoming);
      else state=incoming;
      // 앱별 최소 마이그레이션
      if(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME==='result_gallery_data.json'){
        if(!state.view) state.view='default';
        if(!Array.isArray(state.tagFilter)) state.tagFilter=[];
        if(!Array.isArray(state.loraFilter)) state.loraFilter=[];
        const normalizeV1SubIds=targetItem=>{
          if(!Array.isArray(targetItem?.subs))return;
          const reserved=new Set(targetItem.subs.map(s=>s&&typeof s==='object'?rgNormSubId(s.id):'').filter(Boolean));
          const used=new Set();
          targetItem.subs.forEach((s,si)=>{
            if(!s||typeof s!=='object')return;
            const sid=rgNormSubId(s.id);
            if(sid&&!used.has(sid)){s.id=sid;used.add(sid);return;}
            if(sid||s.thumb||s.thumbKey||s.thumbStripped){
              let nid='sub_leg_'+si;
              while(used.has(nid)||reserved.has(nid))nid+='_';
              s.id=nid;
              used.add(nid);
              reserved.add(nid);
            }else if('id' in s&&s.id!==undefined){
              delete s.id;
            }
          });
        };
        const norm64=v=>typeof v==='string'&&/^[a-fA-F0-9]{64}$/.test(v)?v.toLowerCase():'';
        state.items.forEach(it=>{
          normalizeV1SubIds(it);
          for(const img of [it,...(Array.isArray(it.subs)?it.subs:[])]){
            if(!img||typeof img!=='object')continue;
            const tk=norm64(img.thumbKey),rh=norm64(img.rgThumbHash);
            if(tk)img.thumbKey=tk;
            if(rh)img.rgThumbHash=rh;
            if((typeof img.thumb==='string'&&img.thumb)||tk)img.thumbStripped=false;
          }
        });
        if(!Array.isArray(state.expandedIds)) state.expandedIds=[];
        state.selectedId=state.items?.[0]?.id||null;
      }
      if(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME==='cd_idea_data.json'){
        if(!state.activeTabId || !state.tabs.some(t=>t&&t.id===state.activeTabId)) state.activeTabId=state.tabs[0]?.id||null;
        if(typeof exitSelectMode==='function') exitSelectMode();
        if(typeof pullTabPrefs==='function') pullTabPrefs();
      }
      if(typeof GIST_FILE_NAME!=='undefined' && GIST_FILE_NAME==='archive_data.json'){
        state.selectedId=state.items?.[0]?.id||null;
      }
      if(gname==='result_gallery_data.json'&&typeof saveResultGalleryToIndexedDBNow==='function') await saveResultGalleryToIndexedDBNow({force:true, expectedStartRev:startRev});
      else if(typeof saveResultGalleryToIndexedDBNow==='function') await saveResultGalleryToIndexedDBNow({force:true});
      else if(typeof saveCardsToIndexedDBNow==='function') await saveCardsToIndexedDBNow({force:true});
      else if(typeof flushSave==='function'){
        const ok=await flushSave(gname==='cd_idea_data.json'?{force:true,expectedStartRev:startRev}:{force:true});
        if(ok===false){
          if(typeof window!=='undefined'&&window.__cdLastSaveIdbCommitted){
            const ce=new Error('데이터는 IndexedDB에 저장됐지만 리비전 기록에 실패해 저장을 잠갔어. 새로고침해줘.');
            ce.cdIdbCommitted=true;throw ce;
          }
          throw new Error('로컬 저장에 실패했어.');
        }
      }
      else if(typeof save==='function') {
        const ok=['log_studio_data.json','asset_coder_data.json','emotion_namer_data.json','archive_data.json'].includes(gname)?await save(true,{expectedStartRev:startRev}):await save(true);
        if(ok===false){
          if(gname==='log_studio_data.json'&&typeof window!=='undefined'&&window.__lsLastSaveIdbCommitted){
            const le=new Error('설정은 IndexedDB에 저장됐지만 리비전 기록에 실패해 저장을 잠갔어. 새로고침해줘.');
            le.lsIdbCommitted=true;throw le;
          }
          throw new Error('로컬 저장에 실패했어.');
        }
      }
    }catch(e){
      if(e?.rgIdbCommitted||e?.cdIdbCommitted||e?.lsIdbCommitted){
        try{if(typeof pullTabPrefs==='function')pullTabPrefs();if(typeof renderAll==='function')renderAll();else if(typeof render==='function')render();}catch(_){}
        throw e;
      }
      if(state!==prevState)state=prevState;
      try{
        if(typeof pullTabPrefs==='function') pullTabPrefs();
        if(typeof renderAll==='function') renderAll();
        else if(typeof render==='function') render();
      }catch(_){}
      throw new Error('Drive 데이터를 적용하지 못했어: '+(e.message||e));
    }
    try{
      if(typeof renderAll==='function') renderAll();
      else {
        if(typeof applyView==='function') applyView();
        if(typeof render==='function') render();
      }
    }catch(renderErr){
      console.error('Drive 복원 후 렌더 오류:',renderErr);
      setStatus('Drive 복원 저장은 완료했지만 화면 갱신에 실패했어. 새로고침해줘: '+(renderErr.message||renderErr),'err');
    }
    }finally{
      driveRestoreBusy=false;
    }
  }

  function ensureStyles(){
    if(q('#drive-sync-style'))return;
    const st=document.createElement('style');
    st.id='drive-sync-style';
    st.textContent=`

      .drive-confirm-dialog{position:fixed;inset:0;margin:auto;width:min(460px,calc(100vw - 32px));max-height:calc(100vh - 40px);overflow:auto;box-sizing:border-box;padding:22px;border:1px solid var(--border2,rgba(0,0,0,.2));border-radius:12px;background:var(--bg,#fff);color:var(--text,#1a1a1a);box-shadow:0 16px 50px rgba(0,0,0,.28);font-family:inherit}
      .drive-confirm-dialog::backdrop{background:rgba(0,0,0,.5)}
      .drive-confirm-dialog h2{margin:0 0 14px;font-size:16px;color:#8888CC}
      #drive-confirm-message{font-size:13px;line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere}
      .drive-confirm-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:20px}
      .drive-confirm-actions button{border:1px solid var(--border2,rgba(0,0,0,.2));border-radius:8px;padding:8px 18px;background:var(--bg2,#f7f6f3);color:var(--text,#1a1a1a);font-family:inherit;font-size:13px;font-weight:600;cursor:pointer}
      .drive-confirm-actions button[data-choice="ok"]{background:#8888CC;border-color:#8888CC;color:#fff}
      .drive-confirm-actions button:focus-visible{outline:2px solid #BB6688;outline-offset:3px}
      .drive-sync-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;border:0;background:#8888CC;color:white;border-radius:8px;padding:7px 13px;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;font-family:inherit}.drive-sync-btn:hover{opacity:.86}
      #drive-sync-overlay{position:fixed;inset:0;background:rgba(0,0,0,.36);z-index:10020;display:none;align-items:center;justify-content:center;padding:18px}
      #drive-sync-overlay.open{display:flex}
      .drive-sync-box{width:min(560px,100%);max-height:86vh;overflow:auto;background:var(--bg,#fff);color:var(--text,#1a1a1a);border:.5px solid var(--border2,rgba(0,0,0,.2));border-radius:12px;box-shadow:0 16px 50px rgba(0,0,0,.28);padding:16px}
      .drive-sync-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px}.drive-sync-title{font-size:15px;font-weight:800;color:#8888CC}.drive-sync-close{background:transparent;border:0;color:var(--text3,#999);font-size:18px;cursor:pointer}
      .drive-sync-note{font-size:12px;color:var(--text2,#555);line-height:1.6;background:var(--bg2,#f7f6f3);border:.5px solid var(--border,rgba(0,0,0,.1));border-radius:8px;padding:10px;margin:8px 0 12px}
      .drive-sync-field{display:grid;gap:4px;margin:8px 0}.drive-sync-field label{font-size:10px;color:var(--text3,#999);letter-spacing:.5px;text-transform:uppercase;font-weight:800}.drive-sync-field input{width:100%;background:var(--bg2,#f7f6f3);border:.5px solid var(--border,rgba(0,0,0,.1));border-radius:8px;color:var(--text,#111);font-size:12px;padding:8px 9px;outline:0;font-family:inherit}.drive-sync-field input:focus{border-color:#8888CC}
      .drive-sync-actions{display:flex;gap:7px;flex-wrap:wrap;margin-top:10px}.drive-sync-actions button{border:0;border-radius:8px;padding:8px 12px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit}.drive-main{background:#8888CC;color:#fff}.drive-sub{background:var(--bg2,#f7f6f3);color:var(--text2,#555);border:.5px solid var(--border,rgba(0,0,0,.1))!important}.drive-danger{background:#BB6688;color:#fff}
      .drive-sync-status{font-size:12px;line-height:1.55;margin-top:10px;color:var(--text3,#999);white-space:pre-wrap}.drive-sync-status.ok{color:#6AC8B0}.drive-sync-status.err{color:#BB6688}.drive-sync-status.loading{color:#CCAA88}
      .drive-extra-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:center}
      .drive-extra-delete{font:inherit;font-size:12px;font-weight:600;color:var(--text,#222);border:1px solid #BB6688;background:transparent;border-radius:8px;padding:10px 12px;cursor:pointer}
      .drive-extra-delete:hover,.drive-extra-delete:focus-visible{background:#BB668822;outline:1px solid #BB6688}
      .drive-extra-delete:disabled{opacity:.55;cursor:wait}
      .drive-more-slots>summary{cursor:pointer;padding:10px 4px;font-size:13px;font-weight:600;opacity:.85}
      .drive-more-slots:not([open])>.drive-slot-list{display:none}
      .drive-more-slots>.drive-slot-list{margin-top:3px}
      .drive-slot-list{display:grid;gap:7px;margin-top:12px}.drive-slot{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;text-align:left;background:var(--bg2,#f7f6f3);border:.5px solid var(--border,rgba(0,0,0,.1));border-radius:8px;padding:10px;cursor:pointer;color:var(--text,#111);font-family:inherit}.drive-slot:hover{border-color:#8888CC}.drive-slot b{display:block;font-size:12px}.drive-slot span{display:block;font-size:11px;color:var(--text3,#999);margin-top:3px}.drive-slot i{font-style:normal;color:#8888CC;font-size:18px}
    `;
    document.head.appendChild(st);
  }

  function ensureModal(){
    if(q('#drive-sync-overlay'))return;
    const ov=document.createElement('div');
    ov.id='drive-sync-overlay';
    ov.innerHTML=`
      <div class="drive-sync-box">
        <div class="drive-sync-head">
          <div class="drive-sync-title">Google Drive 동기화</div>
          <button class="drive-sync-close" type="button" title="닫기">×</button>
        </div>
        <div class="drive-sync-note">
          Gist는 그대로 두고, 이 버튼은 Google Drive의 숨김 앱 폴더(appDataFolder)에 현재 앱 데이터를 저장해. Result Gallery는 Drive 저장 때 썸네일까지 같이 보존돼.
        </div>
        <div class="drive-sync-field">
          <label>Google OAuth Client ID</label>
          <input id="drive-client-id" placeholder="예: 000000000000-xxxx.apps.googleusercontent.com">
        </div>
        <div class="drive-sync-field">
          <label>기기 이름</label>
          <input id="drive-device-name" placeholder="예: desktop, phone">
        </div>
        <div class="drive-sync-actions">
          <button class="drive-main" id="drive-connect-btn" type="button">Drive 연결</button>
          <button class="drive-main" id="drive-upload-btn" type="button">Drive에 저장</button>
          <button class="drive-sub" id="drive-load-btn" type="button">Drive에서 불러오기</button>
          <button class="drive-sub" id="drive-forget-btn" type="button">설정 지우기</button>
        </div>
        <div id="drive-sync-status" class="drive-sync-status"></div>
        <div id="drive-slot-list" class="drive-slot-list"></div>
      </div>`;
    document.body.appendChild(ov);
    ov.addEventListener('click',e=>{if(e.target===ov)closeModal()});
    q('.drive-sync-close').onclick=closeModal;
    q('#drive-connect-btn').onclick=connectDrive;
    q('#drive-upload-btn').onclick=uploadDriveSlot;
    if(isLoRALabApp()){
      // 최근 실패 내역은 창을 닫았다 다시 열어도 볼 수 있게 이 페이지 안에서만 유지한다.
      const log=document.createElement('details');
      log.id='lora-drive-last-errors';log.className='drive-more-slots';log.hidden=true;
      const summary=document.createElement('summary'),body=document.createElement('div');
      body.className='drive-sync-status err';
      body.style.cssText='max-height:32vh;overflow:auto;overflow-wrap:anywhere';
      log.append(summary,body);
      const status=q('#drive-sync-status');
      status.style.cssText='max-height:40vh;overflow:auto;overflow-wrap:anywhere';
      status.after(log);
    }
    if(isResultGalleryApp()){
      const diagnose=document.createElement('button');diagnose.type='button';diagnose.className='drive-sub';
      diagnose.id='rg-drive-diagnose-btn';diagnose.textContent='저장 문제 진단';
      diagnose.onclick=()=>{
        const report=rgDiagnoseImages(Array.isArray(state?.items)?state.items:[]);
        rgShowImageDiagnosis(report,true);
        setStatus(report.issues.length?'저장 차단 '+report.issues.length+'카드 / '+report.missingCount+'이미지. 아래 진단 내용을 확인해줘.':'현재 이미지 누락 보호 조건에 해당하는 항목은 없어.',report.issues.length?'err':'ok');
      };
      q('#drive-upload-btn').parentNode.appendChild(diagnose);
      const recover=document.createElement('button');recover.type='button';recover.className='drive-sub';
      recover.id='rg-drive-recover-heads-btn';recover.textContent='빈 대표 이미지 복구';
      recover.onclick=rgRecoverMissingHeads;diagnose.parentNode.appendChild(recover);
    }

    q('#drive-load-btn').onclick=listDriveSlots;
    q('#drive-forget-btn').onclick=async()=>{
      clearInterruptedRestore();
      clearDriveParts();
      driveListingCache.clear();
      verifiedDriveCopies.clear();
      try{localStorage.removeItem(DRIVE_CLIENT_KEY);}catch(_){} accessToken=''; tokenClient=null; setStatus('Drive 설정을 지웠어. 기본 Client ID로 되돌렸어.','ok');
      q('#drive-client-id').value=DEFAULT_DRIVE_CLIENT_ID||'';
      if(!isLoRALabApp()&&!isResultGalleryApp()){
        standardPending.clear();
        let db;
        try{
          db=await openDriveResumeStore(standardResumeDB());
          await db.transact('readwrite',s=>s.clear());
        }catch(_){setStatus('설정은 지웠지만 이 앱의 업로드 재개 정보를 지우지 못했어.','err');}
        finally{db?.close();}
      }
    };
  }

  function openModal(){
    ensureStyles(); ensureModal();
    let savedCid='';try{savedCid=localStorage.getItem(DRIVE_CLIENT_KEY)||'';}catch(_){}
    q('#drive-client-id').value=savedCid||DEFAULT_DRIVE_CLIENT_ID||'';
    q('#drive-device-name').value=deviceName();
    q('#drive-slot-list').innerHTML='';
    setStatus((accessToken?'Drive 연결됨. ':'')+'현재 Drive 파일: '+appFileName(), accessToken?'ok':'');
    q('#drive-sync-overlay').classList.add('open');
  }
  function closeModal(){
    if(driveRestoreBusy||rgDriveRestoring||(typeof window!=='undefined'&&window.loraDriveRestoreBusy)){setStatus('Drive 복원이 진행 중이라 창을 닫을 수 없어. 잠시만 기다려줘.','loading');return;}
    q('#drive-sync-overlay')?.classList.remove('open'); }
  function setStatus(msg,type){
    const el=q('#drive-sync-status'); if(!el)return;
    el.textContent=msg||''; el.className='drive-sync-status'+(type?' '+type:'');
  }

  function injectButton(){
    if(q('#drive-sync-open'))return;
    const btn=document.createElement('button');
    btn.id='drive-sync-open';
    btn.type='button';
    btn.className='drive-sync-btn';
    btn.textContent='Drive';
    btn.onclick=openModal;
    const toolbar=q('.toolbar') || q('#toolbar') || q('header') || document.body;
    toolbar.appendChild(btn);
  }

  function loadGis(){
    return new Promise((resolve,reject)=>{
      if(window.google?.accounts?.oauth2){resolve();return;}
      const old=q('script[data-google-gis]');
      if(old){old.addEventListener('load',resolve,{once:true});old.addEventListener('error',reject,{once:true});return;}
      const s=document.createElement('script');
      s.src='https://accounts.google.com/gsi/client';
      s.async=true; s.defer=true; s.dataset.googleGis='1';
      s.onload=resolve; s.onerror=()=>reject(new Error('Google Identity Services 스크립트를 불러오지 못했어.'));
      document.head.appendChild(s);
    });
  }

  let lastAuthClientId='', authSeq=0;
  function initTokenClient(clientId){
    lastAuthClientId=clientId;
  }

  function requestToken(promptMode='consent', timeoutMs=0, clientId=''){
    const cid=clientId||lastAuthClientId||(tokenClient&&tokenClient._workshopClientId)||'';
    // 동일 프롬프트 요청이 이미 진행 중이면 덮어쓰지 않고 공유한다.
    if(inFlightAuthPromise && pendingAuthResolve && pendingAuthResolve.promptMode===promptMode){
      return inFlightAuthPromise;
    }
    // 조용한 재연결 진행 중 수동 인증이 들어오면 이전 요청을 깔끔히 종료해 미해결 Promise를 남기지 않는다.
    if(pendingAuthResolve){
      const prev=pendingAuthResolve;
      pendingAuthResolve=null;
      prev.reject(new Error('auth_superseded'));
    }
    const reqId=++authSeq;
    const reqState='ws_auth_'+reqId;
    const p=new Promise((resolve,reject)=>{
      let done=false;
      let timer=null;
      const entry={
        id:reqId,
        reqState,
        promptMode,
        resolve:(token)=>{
          if(done) return; done=true;
          if(timer) clearTimeout(timer);
          if(pendingAuthResolve===entry) pendingAuthResolve=null;
          resolve(token);
        },
        reject:(err)=>{
          if(done) return; done=true;
          if(timer) clearTimeout(timer);
          if(pendingAuthResolve===entry) pendingAuthResolve=null;
          reject(err);
        }
      };
      if(timeoutMs){
        timer=setTimeout(()=>{
          entry.reject(new Error('silent_timeout'));
        },timeoutMs);
      }
      pendingAuthResolve=entry;
      try{
        const client=google.accounts.oauth2.initTokenClient({
          client_id:cid,
          scope:DRIVE_SCOPE,
          callback:(resp)=>{
            if(!pendingAuthResolve||pendingAuthResolve.id!==reqId)return;
            if(resp&&resp.state&&resp.state!==reqState)return;
            const pending=pendingAuthResolve;
            pendingAuthResolve=null;
            if(resp&&resp.error){ pending.reject(new Error(resp.error)); return; }
            const tok=resp&&resp.access_token;
            if(!tok){ pending.reject(new Error('Google 인증 토큰을 받지 못했어.')); return; }
            accessToken=tok;
            pending.resolve(accessToken);
          },
          error_callback:(err)=>{
            if(!pendingAuthResolve||pendingAuthResolve.id!==reqId)return;
            const pending=pendingAuthResolve;
            pendingAuthResolve=null;
            const reason=(err&&(err.message||err.type))||'Google 인증 팝업이 닫혔거나 차단됐어.';
            pending.reject(new Error(reason));
          }
        });
        client._workshopClientId=cid;
        tokenClient=client;
        client.requestAccessToken({prompt:promptMode,state:reqState});
      }catch(err){
        entry.reject(err);
      }
    }).finally(()=>{
      if(inFlightAuthPromise===p) inFlightAuthPromise=null;
    });
    inFlightAuthPromise=p;
    return p;
  }

  async function ensureToken(options={}){
    let savedCid='';try{savedCid=localStorage.getItem(DRIVE_CLIENT_KEY)||'';}catch(_){}
    const clientId=(q('#drive-client-id')?.value||savedCid||DEFAULT_DRIVE_CLIENT_ID||'').trim();
    const dev=(q('#drive-device-name')?.value||deviceName()).trim()||'device';
    if(!clientId) throw new Error('Google OAuth Client ID를 먼저 넣어줘.');
    try{localStorage.setItem(DRIVE_CLIENT_KEY,clientId);}catch(_){}
    try{localStorage.setItem(DRIVE_DEVICE_KEY,dev);}catch(_){}
    await loadGis();
    if(accessToken) return accessToken;
    initTokenClient(clientId);
    return await requestToken(options.prompt ?? 'consent', options.timeoutMs || 0, clientId);
  }

  async function trySilentReconnect(){
    let savedCid='';try{savedCid=localStorage.getItem(DRIVE_CLIENT_KEY)||'';}catch(_){return;}
    const clientId=(savedCid||DEFAULT_DRIVE_CLIENT_ID||'').trim();
    if(!clientId || accessToken) return;
    try{
      await loadGis();
      initTokenClient(clientId);
      await requestToken('', 5000, clientId);
      const btn=q('#drive-sync-open');
      if(btn){btn.textContent='Drive ✓'; btn.title='Drive 조용한 재연결 완료';}
    }catch(e){
      // 첫 실행/권한 만료/브라우저 정책 때문에 조용한 재연결이 안 될 수 있음.
      // 이 경우 사용자가 Drive 버튼에서 직접 연결하면 됨.
      console.debug('Drive silent reconnect skipped:', e?.message||e);
    }
  }

  async function connectDrive(){
    driveListingCache.clear();
    verifiedDriveCopies.clear();
    try{setStatus('Drive 연결 중...','loading'); await ensureToken({prompt:'consent'}); const btn=q('#drive-sync-open'); if(btn) btn.textContent='Drive ✓'; setStatus('연결 완료. 이제 Drive 저장/불러오기를 눌러봐.','ok');}
    catch(e){setStatus('연결 실패: '+e.message,'err')}
  }

  async function driveFetch(url,opt={}){
    if(rgNetStats?.pauseUntil>Date.now()&&opt.method!=='DELETE')await rgWaitForLimit(rgNetStats);
    const token=await ensureToken();
    // 인증 대기나 네트워크 재시도 중 잠금이 만료되면 늦은 쓰기를 보내지 않는다.
    if(activeDriveCommit&&(opt.method==='POST'||opt.method==='PATCH')){
      activeDriveCommit();
      if(!opt.signal&&typeof AbortSignal!=='undefined'&&typeof AbortSignal.timeout==='function')
        opt={...opt,signal:AbortSignal.timeout(DRIVE_COMMIT_TTL/2)};
    }
    const headers=Object.assign({},opt.headers||{}, {Authorization:'Bearer '+token});
    const res=await fetch(url,Object.assign({},opt,{headers}));
    if(res.status===401){accessToken=''; const e=new Error('인증이 만료됐어. Drive 연결을 다시 눌러줘.'); e.status=401; throw e;}
    if(!res.ok){
      const err=await res.json().catch(()=>({error:{message:res.statusText}}));
      const e=new Error(err.error?.message || String(res.status));
      e.status=res.status;
      if(loraDriveBusy)e.reason=err.error?.errors?.[0]?.reason||err.error?.status||'';
      if(rgNetStats&&(res.status===403||res.status===429)){
        e.reason=err.error?.errors?.[0]?.reason;
        const after=res.headers?.get?.('Retry-After');
        if(after)e.retryAfterMs=/^\d+$/.test(after)?Number(after)*1000:Math.max(0,Date.parse(after)-Date.now())||0;
      }
      throw e;
    }
    return res;
  }

  async function findDriveFile(){
    const name=appFileName().replace(/'/g,"\\'");
    const params=new URLSearchParams({
      spaces:'appDataFolder',
      orderBy:'modifiedTime desc',
      fields:'files(id,name,modifiedTime,size,version,md5Checksum)',
      q:`name='${name}' and 'appDataFolder' in parents and trashed=false`
    });
    const res=await driveFetch(DRIVE_API+'?'+params.toString());
    const data=await res.json();
    return data.files?.[0]||null;
  }

  function rgParseDriveJson(text){
    const val=JSON.parse(text);
    const st=[];
    let i=0,n=text.length;
    while(i<n){
      const c=text.charCodeAt(i);
      if(c===32||c===9||c===10||c===13){i++;continue;}
      if(c===34){
        const s=i;
        // JSON.parse로 문법을 확인했다. 따옴표 직전의 역슬래시가 홀수일 때만 다음 따옴표를 찾는다.
        // 긴 이미지 문자열도 매 문자마다 JS 코드를 실행하지 않는다.
        do{
          i=text.indexOf('"',i+1);
          if(i<0)throw new SyntaxError('JSON 문자열이 끝나지 않았어.');
          let p=i;
          while(p>s&&text.charCodeAt(p-1)===92)p--;
          if((i-p)%2===0)break;
        }while(true);
        const top=st[st.length-1];
        if(top&&top.t===1&&top.k){
          const key=JSON.parse(text.slice(s,i+1));
          if(key.indexOf('\uFEFF')!==-1){const e=new Error('백업 파일에 허용되지 않는 BOM 위장 키가 포함되어 있어 복원을 중단했어.');e.rgSlotCorrupt=true;throw e;}
          if(top.seen.has(key)){const e=new Error('백업 파일에 중복된 키('+key+')가 포함되어 있어 복원을 중단했어.');e.rgSlotCorrupt=true;throw e;}
          top.seen.add(key);
        }
        i++;continue;
      }
      if(c===123)st.push({t:1,k:true,seen:new Set()});
      else if(c===91)st.push({t:0});
      else if(c===125||c===93)st.pop();
      else if(c===58){const top=st[st.length-1];if(top&&top.t===1)top.k=false;}
      else if(c===44){const top=st[st.length-1];if(top&&top.t===1)top.k=true;}
      i++;
    }
    return val;
  }
  // 일반 앱은 슬롯 전체가 한 JSON이다. 받은 바이트만 같은 창에 임시 보관하며
  // 앱의 state, IndexedDB, Drive에는 검증 전 데이터를 기록하지 않는다.
  const partialDriveFiles=new Map();
  let driveListEpoch=0,listingStandard=false;
  function discardDrivePart(id){
    const part=partialDriveFiles.get(id);
    if(part)clearTimeout(part.timer);
    partialDriveFiles.delete(id);
  }
  function clearDriveParts(){
    driveListEpoch++;
    for(const id of partialDriveFiles.keys())discardDrivePart(id);
  }
  function keepDrivePart(part){
    // 전송이 끊겼을 때는 실제로 받은 부분만 보존한다.
    if(part.offset<part.bytes.length)part.bytes=part.bytes.slice(0,part.offset);
    discardDrivePart(part.id);
    if(partialDriveFiles.size>=2)discardDrivePart(partialDriveFiles.keys().next().value);
    part.timer=setTimeout(()=>discardDrivePart(part.id),60*60*1000);
    part.timer?.unref?.();
    partialDriveFiles.set(part.id,part);
  }
  // 일부 오래된 파일은 SHA-256을 제공하지 않는다. 이때만 Drive의 전송 오류 확인용
  // md5Checksum과 비교한다. 전체 파일을 한 번 더 복제하지 않고 끝 블록만 패딩한다.
  async function driveTransferMd5(bytes){
    const k=Array.from({length:64},(_,i)=>Math.floor(Math.abs(Math.sin(i+1))*4294967296)|0);
    const shifts=[7,12,17,22,5,9,14,20,4,11,16,23,6,10,15,21];
    const n=bytes.length,end=n-n%64,tail=new Uint8Array(n-end<56?64:128);
    tail.set(bytes.subarray(end));tail[n-end]=128;
    const last=new DataView(tail.buffer),src=new DataView(bytes.buffer,bytes.byteOffset,n);
    last.setUint32(tail.length-8,n*8,true);
    last.setUint32(tail.length-4,Math.floor(n/536870912),true);
    let h0=0x67452301,h1=0xefcdab89,h2=0x98badcfe,h3=0x10325476;
    for(let pos=0;pos<end+tail.length;pos+=64){
      if(pos&&pos%(4*1024*1024)===0)await new Promise(resolve=>setTimeout(resolve,0));
      const data=pos<end?src:last,base=pos<end?pos:pos-end;
      let a=h0,b=h1,c=h2,d=h3;
      for(let i=0;i<64;i++){
        const f=i<16?(b&c|~b&d):i<32?(d&b|~d&c):i<48?(b^c^d):(c^(b|~d));
        const j=(i<16?i:i<32?5*i+1:i<48?3*i+5:7*i)&15;
        const v=(a+f+k[i]+data.getInt32(base+j*4,true))|0;
        const s=shifts[(i>>4)*4+i%4];
        a=d;d=c;c=b;b=(b+((v<<s)|(v>>>(32-s))))|0;
      }
      h0=(h0+a)|0;h1=(h1+b)|0;h2=(h2+c)|0;h3=(h3+d)|0;
    }
    const out=new Uint8Array(16),view=new DataView(out.buffer);
    [h0,h1,h2,h3].forEach((v,i)=>view.setInt32(i*4,v,true));
    return Array.from(out,b=>b.toString(16).padStart(2,'0')).join('');
  }
  async function checkDrivePartVersion(part){
    const query=new URLSearchParams({fields:'id,version,size,md5Checksum,sha256Checksum'});
    const f=await (await driveFetch(DRIVE_API+'/'+encodeURIComponent(part.id)+'?'+query)).json();
    if(f.id!==part.id||rgDriveFileStamp(f)!==part.stamp)
      throw new Error('이어받는 동안 Drive 파일이 바뀌었어. 목록을 다시 열어줘.');
    return f.sha256Checksum||'';
  }
  async function readStandardDriveText(file){
    const id=file.id,total=Number(file.size),stamp=rgDriveFileStamp(file),epoch=driveListEpoch;
    const saved=partialDriveFiles.get(id);
    discardDrivePart(id);
    const part=saved?.stamp===stamp?saved:{id,stamp,offset:0,bytes:null,joined:false};
    const url=DRIVE_API+'/'+encodeURIComponent(id)+'?alt=media';
    const checkActive=()=>{if(epoch!==driveListEpoch)throw new Error('Drive 설정이 변경되어 불러오기를 중단했어.');};
    let lastReport=0;
    for(let attempt=0;;attempt++){
      try{
        checkActive();
        if(part.offset<total){
          const from=part.offset;
          if(from){
            await checkDrivePartVersion(part);
            checkActive();
            setStatus('Drive 백업 이어받는 중… '+formatBytes(from)+' / '+formatBytes(total),'loading');
          }
          const res=await driveFetch(url,from?{headers:{Range:'bytes='+from+'-'}}:{});
          const reader=res.body?.getReader?.();
          let complete=false;
          try{
            checkActive();
            if(res.status===206){
              // 일부 브라우저에서는 Content-Range가 노출되지 않는다. 합친 결과의 체크섬은 항상 대조한다.
              const range=res.headers?.get('Content-Range');
              if(!from||(range&&range!=='bytes '+from+'-'+(total-1)+'/'+total))
                throw new Error('Drive 이어받기 범위가 맞지 않아 중단했어.');
              part.joined=true;
            }else if(res.status===200){
              // 서버가 Range를 무시한 경우: 앞부분을 붙이지 않고 새 응답으로 교체한다.
              part.offset=0;
              part.joined=!!from;
            }else throw new Error('예상하지 못한 Drive 다운로드 응답이야.');
            const add=chunk=>{
              checkActive();
              if(part.offset+chunk.byteLength>total)throw new Error('Drive 백업 크기가 달라져 중단했어.');
              if(!part.offset&&chunk.byteLength===total)part.bytes=chunk;
              else{
                if(!part.bytes||part.bytes.byteLength!==total){
                  const buf=new Uint8Array(total);
                  if(part.offset)buf.set(part.bytes);
                  part.bytes=buf;
                }
                part.bytes.set(chunk,part.offset);
              }
              part.offset+=chunk.byteLength;
              if(total>1024*1024&&Date.now()-lastReport>300){
                lastReport=Date.now();
                setStatus((from?'Drive 백업 이어받는 중… ':'Drive 백업 받는 중… ')+formatBytes(part.offset)+' / '+formatBytes(total),'loading');
              }
            };
            if(reader){
              for(;;){
                const {done,value}=await reader.read();
                if(done)break;
                add(value);
              }
            }else add(new Uint8Array(await res.arrayBuffer()));
            complete=true;
          }finally{
            if(reader){
              if(!complete)try{await reader.cancel();}catch(_){}
              reader.releaseLock?.();
            }
          }
          if(part.offset!==total)throw new TypeError('Drive download stream ended early');
        }
        if(part.joined){
          const expected=await checkDrivePartVersion(part);
          checkActive();
          let valid;
          if(expected&&globalThis.crypto?.subtle){
            const hash=await crypto.subtle.digest('SHA-256',part.bytes);
            const hex=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
            valid=hex===expected.toLowerCase();
          }else valid=(await driveTransferMd5(part.bytes))===file.md5Checksum.toLowerCase();
          if(!valid)throw new Error('이어받은 Drive 백업의 체크섬이 일치하지 않아 중단했어.');
        }
        checkActive();
        return new TextDecoder('utf-8',{fatal:true}).decode(part.bytes);
      }catch(e){
        checkActive();
        const retry=rgIsNetError(e)||e?.name==='AbortError'||e?.status===408||e?.status===429||(e?.status>=500&&e.status<600);
        if(part.offset===total)part.joined=true;
        if(retry&&attempt<2){
          await new Promise(resolve=>setTimeout(resolve,attempt?2000:750));
          continue;
        }
        if(part.offset&&(retry||e?.status===401||e?.status===403)){
          keepDrivePart(part);
          const error=new Error((e.message||e)+' · '+formatBytes(part.offset)+' 받음. 이 창에서 1시간 안에 연결을 확인하고 다시 불러와줘.');
          error.status=e.status;
          throw error;
        }
        throw e;
      }
    }
  }

  // 목록에서만 사용한다. 이전과 같은 총 16 MiB 한도에서 단일 파일은 두 자리의 용량을 쓸 수 있다.
  const driveListingCache=new Map();
  async function readListedDriveFile(file,standard=false,single=false){
    const stamp=rgDriveFileStamp(file);
    const cached=driveListingCache.get(file.id);
    if(stamp&&cached?.stamp===stamp)return JSON.parse(cached.text);
    driveListingCache.delete(file.id);
    const remember=text=>{
      const limit=(standard&&single?16:8)*1024*1024;
      const size=Number(file.size);
      if(!stamp||!(size>0&&size<=limit)||text.length>limit)return;
      let used=size;
      for(const entry of driveListingCache.values())used+=entry.size;
      for(const [id,entry] of driveListingCache){
        if(driveListingCache.size<2&&used<=16*1024*1024)break;
        driveListingCache.delete(id);
        used-=entry.size;
      }
      driveListingCache.set(file.id,{stamp,text,size});
    };
    if(standard&&stamp&&Number.isSafeInteger(Number(file.size))&&Number(file.size)>0){
      const text=await readStandardDriveText(file);
      const data=rgParseDriveJson(text);
      remember(text);
      return data;
    }
    return await readDriveFile(file.id,remember);
  }
  async function readDriveFile(fileId,onVerified,fresh=false){
    const res=await driveFetch(`${DRIVE_API}/${fileId}?alt=media`,fresh?{cache:'no-store'}:undefined);
    let buf;
    if(typeof res.arrayBuffer==='function')buf=await res.arrayBuffer();
    else if(res.body&&typeof res.body.getReader==='function'){
      const reader=res.body.getReader(),chunks=[];
      let len=0;
      try{
        for(;;){
          const {done,value}=await reader.read();
          if(done)break;
          chunks.push(value);len+=value.byteLength;
        }
      }finally{reader.releaseLock?.();}
      buf=new Uint8Array(len);
      let offset=0;
      for(const chunk of chunks){buf.set(chunk,offset);offset+=chunk.byteLength;}
    }else if(typeof res.text==='function')return rgParseDriveJson(await res.text());
    else return await res.json();
    let text;
    try{text=new TextDecoder('utf-8',{fatal:true}).decode(buf);}
    catch(e){e.rgSlotCorrupt=true;throw e;}
    const parsed=rgParseDriveJson(text);
    if(onVerified)onVerified(text);
    return parsed;
  }

  // 임의 파일명으로 appDataFolder에서 파일 하나를 찾는다. (분리 저장용)
  async function findDriveFileByName(name){
    const safe=String(name).replace(/'/g,"\\'");
    const params=new URLSearchParams({
      spaces:'appDataFolder',
      orderBy:'modifiedTime desc',
      fields:'files(id,name,modifiedTime,size,version,md5Checksum)',
      q:`name='${safe}' and 'appDataFolder' in parents and trashed=false`
    });
    const res=await driveFetch(DRIVE_API+'?'+params.toString());
    const data=await res.json();
    return data.files?.[0]||null;
  }

  async function listDriveFilesByName(name,prefix=false,fresh=false,slotHashes=false,signal){
    const safe=String(name).replace(/'/g,"\\'");
    const out=[];
    let pageToken='';
    do{
      const params=new URLSearchParams({
        spaces:'appDataFolder',orderBy:'modifiedTime desc',
        fields:'nextPageToken,incompleteSearch,files(id,name,createdTime,modifiedTime,size,version,md5Checksum'+(slotHashes?',sha256Checksum':'')+')',
        q:`name${prefix?' contains ':'='}'${safe}' and 'appDataFolder' in parents and trashed=false`,
        pageSize:'100'
      });
      if(pageToken)params.set('pageToken',pageToken);
      const res=await driveFetch(DRIVE_API+'?'+params.toString(),fresh?{cache:'no-store',signal}:undefined);
      const data=await res.json();
      if(data.incompleteSearch)throw new Error('Drive 파일 목록이 불완전해 작업을 중단했어.');
      if(Array.isArray(data.files))out.push(...data.files.filter(f=>f&&f.id));
      pageToken=data.nextPageToken||'';
    }while(pageToken);
    return out;
  }

  // 접두사로 시작하는 파일들을 한 번에(페이지네이션 포함) 조회해 {파일명: id} 맵으로 돌려준다.
  // 카드마다 개별 검색하던 걸 1회 조회로 줄이고, 중단 후 재저장 시 중복 생성을 막는다.
  async function listDriveFilesByPrefix(prefix,forLoraSave=false){
    const stamps=new Map(),byId=new Map();
    const map={};
    const safe=String(prefix).replace(/'/g,"\\'");
    let pageToken='';
    do{
      const params=new URLSearchParams({
        spaces:'appDataFolder',
        fields:'nextPageToken,incompleteSearch,files(id,name,version,md5Checksum,size'+(forLoraSave?',sha256Checksum':'')+')',
        q:`name contains '${safe}' and 'appDataFolder' in parents and trashed=false`,
        pageSize:'1000'
      });
      if(pageToken) params.set('pageToken',pageToken);
      const res=await driveFetch(DRIVE_API+'?'+params.toString(),forLoraSave?{cache:'no-store'}:undefined);
      const data=await res.json();
      if(data.incompleteSearch)throw new Error('Drive 이미지 파일 목록이 불완전해 작업을 중단했어.');
      if(forLoraSave&&!Array.isArray(data.files))throw new Error('Drive 이미지 목록의 파일 정보를 확인하지 못했어.');
      (data.files||[]).forEach(f=>{
        if(forLoraSave&&(!f?.id||!f.name))throw new Error('Drive 이미지 목록에 이름 또는 ID가 빠져 있어.');
        if(!f||!f.name||f.name.indexOf(prefix)!==0)return;
        if(forLoraSave)byId.set(f.id,f);
        if(!(f.name in map))map[f.name]=f.id;
        const st=typeof rgDriveFileStamp==='function'?rgDriveFileStamp(f):'';
        if(st)stamps.set(f.id,st);
      });
      pageToken=data.nextPageToken||'';
    }while(pageToken);
    Object.defineProperty(map,'__stamps',{value:stamps,enumerable:false});
    if(forLoraSave)Object.defineProperty(map,'__files',{value:byId,enumerable:false});
    return map;
  }

  function multipartBody(metadata, contentObj){
    const boundary='workshop_drive_'+Math.random().toString(36).slice(2);
    // 대용량 이미지가 많은 앱에서는 pretty-print 공백도 수 MB까지 불어날 수 있어서 compact JSON으로 저장한다.
    const content=JSON.stringify(contentObj);
    const body=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
    return {body,boundary};
  }

  async function writeDriveFile(fileId, payload, fileName){
    const nm=fileName||appFileName();
    const metadata=fileId?{}:{name:nm,parents:['appDataFolder'],mimeType:'application/json'};
    const mp=multipartBody(metadata,payload);
    const method=fileId?'PATCH':'POST';
    const url=fileId?`${DRIVE_UPLOAD}/${fileId}?uploadType=multipart&fields=id,name,modifiedTime,version,md5Checksum,size`:`${DRIVE_UPLOAD}?uploadType=multipart&fields=id,name,modifiedTime,version,md5Checksum,size`;
    const res=await driveFetch(url,{method,headers:{'Content-Type':'multipart/related; boundary='+mp.boundary},body:mp.body});
    return await res.json();
  }

  function slotMeta(slot,i){
    const st=slot.state||slot;
    let count='';
    if(Array.isArray(st.tabs)) count=`탭 ${st.tabs.length}개 / 카드 ${st.tabs.reduce((s,t)=>s+(Array.isArray(t?.cards)?t.cards.length:0),0)}개`;
    else if(Array.isArray(st.items)) count=`항목 ${st.items.length}개`;
    else if(Array.isArray(st.cards)) count=`카드 ${st.cards.length}개`;
    const t=typeof slot.savedAt==='string'||typeof slot.savedAt==='number'?new Date(slot.savedAt).toLocaleString('ko-KR',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}):'시간 불명';
    return `${t} · ${typeof slot.device==='string'&&slot.device||'기기 불명'}${count?' · '+count:''}`;
  }

  async function withDriveSaveLock(saveSlots){
    if(typeof navigator==='undefined'||typeof navigator.locks?.request!=='function')return await saveSlots(false);
    return await navigator.locks.request('memo_drive_save_'+appFileName(),{ifAvailable:true},async lock=>{
      if(!lock)throw new Error('다른 탭에서 Drive 저장 중이야. 끝난 뒤 다시 시도해줘.');
      return await saveSlots(true);
    });
  }
  async function uploadDriveSlot(){
    if(isLoRALabApp()||isResultGalleryApp()){
      try{return await withDriveSaveLock(isLoRALabApp()?uploadDriveSlotLoRA:uploadDriveSlotRG);}
      catch(e){setStatus('Drive 저장 실패: '+(e.message||e),'err');return;}
    }
    if(typeof window!=='undefined'&&window.__memoStorageLocked){setStatus('저장소 불러오기가 완료되지 않았거나 실패해서 Drive 저장을 막았어. 새로고침 후 다시 시도해줘.','err');return;}
    if(genericDriveBusy||driveRestoreBusy){setStatus('현재 Drive 작업이 끝날 때까지 기다려줘.','loading');return;}
    genericDriveBusy=true;
    try{
      setStatus('Drive 저장 중...','loading');
      if(typeof saveResultGalleryToIndexedDBNow==='function') await saveResultGalleryToIndexedDBNow();
      else if(typeof saveCardsToIndexedDBNow==='function') await saveCardsToIndexedDBNow();
      else if(typeof flushSave==='function') { const ok=await flushSave(); if(ok===false) throw new Error('로컬 저장에 실패했어.'); }
      else if(typeof save==='function') { const ok=await save(); if(ok===false) throw new Error('로컬 저장에 실패했어.'); }

      // 수동 저장은 동일 출처의 탭끼리만 잠근다. Web Locks 미지원 시 기존 Drive 잠금을 유지한다.
      await withDriveSaveLock(saveStandardDriveSlots);
    }catch(e){setStatus('Drive 저장 실패: '+(e.message||e),'err')}
    finally{genericDriveBusy=false;}
  }

  // 일반 앱은 슬롯을 JSON 파일 하나로 저장한다. 재시도할 때 계정과 앱을 먼저 구분하고
  // 원본·대상 버전 및 직렬화한 전체 내용까지 같은 경우에만 Drive가 받은 위치를 묻는다.
  const standardResumeDB=()=>appFileName()+'.driveUpload.db';
  const standardPending=new Map();
  const standardChunkSize=1024*1024;
  // 세션 주소가 다른 계정·파일·내용의 기록에 섞이지 않도록 해당 조건과 함께 보호한다.
  const standardSessionAAD=r=>new TextEncoder().encode(JSON.stringify([r.id,r.binding,r.hash,r.savedAt,r.updatedAt]));
  async function sealStandardSession(record){
    const {url,...row}=record;
    const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const sealed=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:standardSessionAAD(row)},key,new TextEncoder().encode(url));
    return {...row,key,iv,sealed};
  }
  async function standardUploadContext(){
    const token=await ensureToken();
    const about=await (await driveFetch('https://www.googleapis.com/drive/v3/about?fields=user(permissionId)',{cache:'no-store'})).json();
    const user=about?.user?.permissionId;
    if(!user||token!==accessToken)throw new Error('Drive 계정을 확인하지 못했어. 다시 연결해줘.');
    const id=JSON.stringify([appFileName(),lastAuthClientId,user]);
    let db,record;
    // WebCrypto 미지원 시에는 전체 내용을 같은 창에서만 비교한다. 데이터나 OAuth 토큰은 DB에 남기지 않는다.
    if(globalThis.crypto?.subtle){
      try{
        db=await openDriveResumeStore(standardResumeDB());
        const row=await db.transact('readonly',s=>s.get(id));
        if(row)try{
          const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:row.iv,additionalData:standardSessionAAD(row)},row.key,row.sealed);
          record={...row,url:new TextDecoder().decode(bytes)};
        }catch(_){ /* 손상된 기록은 사용하지 않고 새 세션을 열 때 교체한다. */ }
      }catch(_){db?.close();db=null;}
    }
    record=standardPending.get(id)||record;
    const check=()=>{
      if(token!==accessToken)throw new Error('Drive 연결이 바뀌어 저장을 중단했어. 다시 연결해줘.');
      if(activeDriveCommit)activeDriveCommit();
    };
    return {
      id,token,check,record,
      persistent:!!db&&!standardPending.has(id),
      async keep(next){
        check();
        record=next;
        if(db){
          try{
            const sealed=await sealStandardSession(next);
            check();
            await db.transact('readwrite',s=>s.put(sealed));
            record=sealed;
            this.persistent=true;standardPending.delete(id);return;
          }
          catch(_){this.persistent=false;}
        }
        check();
        standardPending.set(id,next);
      },
      async finish(){
        if(!record)return;
        if(standardPending.get(id)===record)standardPending.delete(id);
        if(db&&record.iv)await db.transact('readwrite',s=>{
          const req=s.get(id);
          req.onsuccess=()=>{if(String(req.result?.iv)===String(record.iv))s.delete(id);};
        });
      },
      close:()=>db?.close()
    };
  }
  // 세션 URI는 Google이 반환한 업로드 경로로만 제한한다.
  function validStandardSession(url,endpoint){
    try{
      const u=new URL(url);
      return !u.username&&!u.password&&!u.hash&&u.origin+u.pathname===endpoint&&
        u.searchParams.get('uploadType')==='resumable'&&!!u.searchParams.get('upload_id');
    }catch(_){return false;}
  }
  async function standardFingerprint(payload){
    const json=JSON.stringify(payload);
    return globalThis.crypto?.subtle?rgSha256(json):json;
  }
  function standardOffset(response,total){
    const range=response.headers.get('Range');
    if(!range)return 0;
    const m=/^bytes=0-(\d+)$/i.exec(range.trim());
    const next=m?Number(m[1])+1:NaN;
    if(!Number.isSafeInteger(next)||next<1||next>=total)throw new Error('Drive가 받은 위치를 확인하지 못했어.');
    return next;
  }
  async function uploadStandardJSON(ctx,source,plan,commit,targetId,payload,name){
    const endpoint=DRIVE_UPLOAD+(targetId?'/'+encodeURIComponent(targetId):'');
    const binding=JSON.stringify([source?.id||'',plan.stamp,targetId,plan.previousStamp||'']);
    const old=ctx.record,slot=payload.slots[0];
    const request=async(url,method,headers,body)=>{
      ctx.check();
      let res;
      try{
        // PUT의 Location 없는 308은 전송 중간 응답이다. redirect:error는 이 응답까지 차단한다.
        res=await fetch(url,{method,headers:{...headers,Authorization:'Bearer '+ctx.token},body,
          redirect:method==='PUT'?'follow':'error',cache:'no-store',referrerPolicy:'no-referrer',
          signal:typeof AbortSignal!=='undefined'&&AbortSignal.timeout?AbortSignal.timeout(DRIVE_COMMIT_TTL/2):undefined});
      }catch(_){throw new Error('Drive 전송이 끊겼어.');}
      if(res.redirected)throw new Error('Drive 전송 주소가 바뀌어 응답을 사용하지 않았어.');
      if(res.status===401){
        if(accessToken===ctx.token)accessToken='';
        throw new Error('인증이 만료됐어. Drive 연결을 다시 눌러줘.');
      }
      if(!res.ok&&!(method==='PUT'&&[308,400,404,410].includes(res.status)))
        throw new Error('Drive 전송 오류 ('+res.status+')');
      return res;
    };
    // 긴 전송 중 다른 탭·기기가 백업 세대를 바꿨으면 마지막 PUT을 보내지 않는다.
    async function checkDestination(){
      if(commit)await commit.verify();
      const files=await listDriveFilesByName(name,false,true);
      const head=files[0],target=targetId&&files.find(f=>f.id===targetId);
      if((head?.id||'')!==(source?.id||'')||(head&&rgDriveFileStamp(head)!==plan.stamp)||
        (targetId&&(!target||rgDriveFileStamp(target)!==plan.previousStamp||
          (commit&&await legacyDriveHeadId(name)===targetId))))
        throw new Error('다른 창이나 기기에서 백업을 변경했어. 백업 목록을 확인해줘.');
      ctx.check();
    }
    const jsonType='application/json';
    let url='',offset=0,hash;
    const put=(range,body)=>request(url,'PUT',{'Content-Type':jsonType,'Content-Range':'bytes '+range},body);
    const savedAt=slot.savedAt,updatedAt=payload.updatedAt;
    if(old?.binding===binding&&old.id===ctx.id&&validStandardSession(old.url,endpoint)&&
      Number.isFinite(Date.parse(old.savedAt))&&Number.isFinite(Date.parse(old.updatedAt))){
      slot.savedAt=old.savedAt;payload.updatedAt=old.updatedAt;
      hash=await standardFingerprint(payload);
      if(hash===old.hash)url=old.url;
      else{slot.savedAt=savedAt;payload.updatedAt=updatedAt;hash=null;}
    }
    const blob=new Blob([JSON.stringify(payload)],{type:jsonType}),total=blob.size;
    if(url){
      setStatus('중단된 업로드 확인 중…','loading');
      const probe=await put('*/'+total,new Blob([]));
      if(probe.ok)return probe.json();
      if(probe.status===308)offset=standardOffset(probe,total);
      else url=''; // 만료된 세션
    }
    if(!url){
      hash=hash||await standardFingerprint(payload);
      const meta=targetId?{}:{name,parents:['appDataFolder'],mimeType:jsonType};
      const init=await request(endpoint+'?uploadType=resumable&fields=id,name,modifiedTime,version,md5Checksum,size',
        targetId?'PATCH':'POST',{'Content-Type':'application/json; charset=UTF-8',
          'X-Upload-Content-Type':jsonType,'X-Upload-Content-Length':String(total)},JSON.stringify(meta));
      url=init.headers.get('Location');
      if(!validStandardSession(url,endpoint))throw new Error('Drive의 이어쓰기 주소를 확인하지 못했어.');
      await ctx.keep({id:ctx.id,url,binding,savedAt:slot.savedAt,updatedAt:payload.updatedAt,hash});
    }
    ctx.resumed=offset;
    for(;;){
      const end=Math.min(offset+standardChunkSize,total);
      if(end===total)await checkDestination();
      setStatus((ctx.resumed?'Drive 이어서 저장 중':'Drive 저장 중')+' · '+formatBytes(offset)+' / '+formatBytes(total)+
        (ctx.persistent?'':'\n이 창에서만 이어서 저장할 수 있어.'),'loading');
      const res=await put(offset+'-'+(end-1)+'/'+total,blob.slice(offset,end,jsonType));
      if(res.ok)return res.json();
      if(res.status!==308)throw new Error('Drive 업로드 세션을 다시 확인해야 해.');
      const next=standardOffset(res,total);
      if(next<=offset||next>end)throw new Error('Drive가 받은 위치가 예상 범위를 벗어났어.');
      offset=next;
    }
  }

  async function saveStandardDriveSlots(localLock){
    let commit,ctx;
    try{
      ctx=await standardUploadContext();
      let {files,checked}=localLock?await listDriveCopiesForSave(appFileName()):{};
      const file=localLock?files[0]:await findDriveFile();
      const maxSlots=getDriveSlotMax();
      let targetFile=file;
      const origStamp=await driveMainStamp(targetFile,true);
      const currentSlot={savedAt:nowIso(),device:deviceName(),app:appLabel(),state:getStateForDrive()};
      let slots=[],spare=null,previous;

      if(maxSlots>1 && file){
        try{
          const old=localLock?await readDriveCopy(file,origStamp):await readDriveFile(file.id);
          if(!old||typeof old!=='object'||!Array.isArray(old.slots)){
            const ok=await driveConfirm('기존 Drive 백업 형식을 읽을 수 없어.\n지금 내용으로 덮어쓸까? 이전 슬롯은 사라져.');
            if(!ok){setStatus('저장을 취소했어. 기존 Drive 백업은 그대로야.','err');return;}
            slots=[];
          }else{
            previous=old;
            slots=old.slots;
            spare=driveRotationSpare(old,appFileName());
          }
        }catch(e){
          if(rgIsTransientOrAuthError(e)){
            throw new Error('기존 Drive 백업을 읽지 못해 저장을 중단했어. 기존 백업은 그대로야: '+(e.message||e));
          }
          const ok=await driveConfirm('기존 Drive 백업이 손상되어 읽을 수 없어.\n지금 내용으로 덮어쓸까? 이전 슬롯은 사라져.');
          if(!ok){setStatus('저장을 취소했어. 기존 Drive 백업은 그대로야.','err');return;}
          slots=[];
        }
      }
      // 최종 PUT 응답만 끊겼으면 이미 저장된 전체 내용과 현재 상태를 확인해 중복 슬롯을 만들지 않는다.
      const pending=ctx.record;
      if(pending&&previous&&slots[0]?.savedAt===pending.savedAt&&
        rgJsonEqual(slots[0],{...currentSlot,savedAt:pending.savedAt})&&await standardFingerprint(previous)===pending.hash){
        const latest=(await listDriveFilesByName(appFileName(),false,true))[0];
        ctx.check();
        if(latest?.id!==file.id||rgDriveFileStamp(latest)!==origStamp)
          throw new Error('저장 결과 확인 중 백업이 변경됐어. 목록을 확인해줘.');
        let cleanup='';
        try{await ctx.finish();}catch(_){cleanup='\n재개 기록을 정리하지 못했어.';}
        setStatus('Drive 저장 완료!\n중단 전에 저장된 백업을 확인했어. 다시 전송하지 않았어.'+cleanup,'ok');
        safeToast('☁️ Drive 저장 완료');
        return;
      }
      // 새 슬롯을 맨 앞에 추가하고, 앱별 최대 슬롯 수만큼만 보존한다.
      let stamp=origStamp;
      if(!localLock){
        commit=await acquireDriveCommit();
        ({file:targetFile,slots,stamp,spare,files}=await driveMergeBeforeWrite(()=>listDriveFilesByName(appFileName()),targetFile,origStamp,slots,maxSlots,spare));
      }
      const plan=await driveRotationTarget(appFileName(),targetFile,stamp,slots,maxSlots,spare,files,localLock?readDriveCopy:null);
      slots=[currentSlot,...slots.slice(0,maxSlots-1)];

      const appFile=(typeof GIST_FILE_NAME!=='undefined'&&GIST_FILE_NAME)?GIST_FILE_NAME:appFileName();
      const payload={version:1,kind:'workshop-drive-slots',appFile,updatedAt:nowIso(),slots};
      if(plan.spare)payload.rotationSpare=plan.spare;
      const approx=byteSizeOfJson(payload);
      setStatus(`Drive 업로드 준비 중...\n예상 저장 크기: ${formatBytes(approx)}\n슬롯: ${slots.length}개${isLoRALabApp()?' · LoRA Lab은 용량 보호를 위해 최신 2슬롯만 보존':''}`,'loading');

      const write=(id,data,name)=>uploadStandardJSON(ctx,targetFile,plan,commit,id,data,name);
      const {written,note}=await publishDriveSlots(commit,appFileName(),targetFile,plan,payload,checked,write);
      let extra=ctx.resumed?'\n중단 전 전송 재사용 '+formatBytes(ctx.resumed):'';
      try{await ctx.finish();}catch(_){extra+='\n저장은 완료됐지만 재개 기록을 정리하지 못했어.';}
      setStatus(`Drive 저장 완료!\n파일: ${written.name}\n슬롯: ${slots.length}개\n저장 크기: ${formatBytes(approx)}${extra}${note}`, 'ok');
      safeToast('☁️ Drive 저장 완료');
    }catch(e){
      throw new Error((e.message||e)+'\n같은 '+(ctx?.persistent?'브라우저':'창')+'에서 ‘Drive에 저장’을 다시 누르면 이어서 저장할 수 있는지 확인해.');
    }finally{ctx?.close();if(commit)await commit.release();}
  }

  function appendDriveSlots(slots,labelPrefix,listStartRev){
    const list=q('#drive-slot-list');
    slots.forEach((slot,i)=>{
      const title=labelPrefix
        ?(i===0?'📦 '+labelPrefix+(labelPrefix.startsWith('구형')?' 최신':''):'📦 '+labelPrefix+' · 슬롯 '+(i+1))
        :(i===0?'🟢 최신':'📁 슬롯 '+(i+1));
      const b=rgActionButton(title, slotMeta(slot,i), async()=>{
        if(!await driveConfirm('현재 로컬 데이터를 '+(labelPrefix||'이 Drive 슬롯')+'으로 덮어쓸까?'))return;
        await applyDriveState(slot,{expectedStartRev:listStartRev});
        setStatus('Drive 불러오기 완료.', 'ok');
        safeToast('☁️ Drive 불러오기 완료');
        closeModal();
      });
      list.appendChild(b);
    });
  }
  async function renderSingleFileSlots(file,labelPrefix='',initialRev){
    const rev=typeof initialRev==='string'?initialRev:readCurrentAppRev();
    setStatus('Drive에서 슬롯 읽는 중...','loading');
    const data=await readDriveFile(file.id);
    const slots=Array.isArray(data?.slots)?data.slots.filter(s=>s&&typeof s==='object'&&!Array.isArray(s)):[];
    if(!slots.length)throw new Error('저장된 슬롯이 비어 있어.');
    q('#drive-slot-list').innerHTML='';
    appendDriveSlots(slots,labelPrefix,rev);
    setStatus('불러올 슬롯을 골라. 현재 로컬 데이터는 덮어써져.', '');
  }

  // 각 파일을 독립적으로 읽는다. 손상된 v2나 일부 파일의 읽기 오류는 다른 복원 경로를 막지 않는다.
  async function listStandardDriveSlots(rev){
    const lora=isLoRALabApp(),list=q('#drive-slot-list'),warnings=[];
    const primary=lora?loraMainFileName():appFileName();
    const listFiles=async(name,label)=>{
      try{return await listDriveFilesByName(name);}
      catch(e){warnings.push(label+' 목록 확인 실패: '+(e.message||e));return [];}
    };
    let combined=null;
    if(lora)try{combined=await listDriveFilesByName(appFileName().replace(/\.json$/,''),true);}
    catch(e){if(rgIsTransientOrAuthError(e))throw e;}
    const files=combined?combined.filter(f=>f.name===primary):await listFiles(primary,lora?'LoRA v2':'Drive');
    const legacy=combined?combined.filter(f=>f.name===appFileName()):lora?await listFiles(appFileName(),'구형 v1'):[];
    if(!lora&&!warnings.length)for(const [id,part] of partialDriveFiles){
      if(!files.some(f=>f.id===id&&rgDriveFileStamp(f)===part.stamp))discardDrivePart(id);
    }
    const pair=files.length===2&&files.every(f=>Number(f.size)<=8*1024*1024)
      ?await Promise.allSettled(files.map(f=>readListedDriveFile(f,!lora))):null;
    if(!files.length&&!warnings.length&&legacy.length===1)return await renderSingleFileSlots(legacy[0],'구형 v1',rev);
    const seen=[],groups=[];
    let extra=0,covered=[],spare=null;
    for(const [i,file] of files.entries()){
      try{
        if(pair&&pair[i].status==='rejected')throw pair[i].reason;
        const data=pair?pair[i].value:await readListedDriveFile(file,!lora,files.length===1);
        if(!Array.isArray(data?.slots)||!data.slots.length)throw new Error('슬롯 목록이 없거나 비어 있어.');
        const slots=data.slots.filter(s=>s&&typeof s==='object'&&!Array.isArray(s)&&(!lora||Array.isArray(s.state?.cards||s.cards)));
        if(!slots.length)throw new Error('읽을 수 있는 슬롯이 없어.');
        if(slots.length!==data.slots.length)warnings.push('일부 슬롯의 형식이 올바르지 않아 제외했어.');
        if(file===files[0])spare=driveRotationSpare(data,primary);
        const redundant=driveCopyCovered(covered,slots,getDriveSlotMax())||
          (file!==files[0]&&matchesRotationSpare(spare,file.id,rgDriveFileStamp(file)));
        covered=slots;
        if(redundant)continue;
        const unique=slots.filter(s=>!seen.some(other=>other.savedAt===s.savedAt&&rgJsonEqual(s,other)));
        if(!unique.length)continue;
        const label=seen.length?'다른 저장본 '+(++extra):(!lora&&i>0?'이전 저장본':'');
        groups.push({slots:unique,label});
        seen.push(...unique);
      }catch(e){
        const reason=e instanceof SyntaxError||e.rgSlotCorrupt?'파일 형식이 손상됐어.':(e.message||e);
        warnings.push((lora?'LoRA v2':'Drive')+' 파일 읽기 실패: '+reason);
        if(!lora&&!pair&&e?.status===401)break;
      }
    }
    list.innerHTML='';
    for(const {slots,label} of groups)appendDriveSlots(slots,label,rev);
    for(const [i,file] of legacy.entries()){
      const label='구형 v1'+(legacy.length>1?' '+(i+1):'');
      list.appendChild(rgActionButton('📦 구형 백업(v1 단일 파일) 보기'+(legacy.length>1?' '+(i+1):''),
        formatBytes(Number(file.size)||0)+' · 분리 저장 이전 백업',()=>renderSingleFileSlots(file,label,rev)));
    }
    const available=seen.length||legacy.length;
    let message=available?'불러올 슬롯을 골라. 현재 로컬 데이터는 덮어써져.':
      warnings.length?'불러올 슬롯을 확인하지 못했어.':'아직 Drive에 저장된 파일이 없어. 먼저 Drive에 저장을 눌러봐.';
    if(extra)message+='\n동시에 저장됐을 수 있는 다른 저장본도 표시했어. 기기와 시각을 확인해줘.';
    if(warnings.length)message+='\n⚠ '+warnings.join('\n')+(legacy.length?'\n구형 백업(v1) 보기를 눌러 확인할 수 있어.':'');
    setStatus(message,available?'':'err');
  }
  async function listDriveSlots(){
    const listStartRev=readCurrentAppRev();
    const standard=!isLoRALabApp()&&!isResultGalleryApp();
    if(standard&&listingStandard)return;
    if(standard)listingStandard=true;
    try{
      setStatus('Drive에서 슬롯 읽는 중...','loading');
      q('#drive-slot-list').innerHTML='';
      if(!isResultGalleryApp())return await listStandardDriveSlots(listStartRev);
      if(await rgListSlotsRG(listStartRev))return;
      const file=await findDriveFile();
      if(!file){setStatus('아직 Drive에 저장된 파일이 없어. 먼저 Drive에 저장을 눌러봐.','err');return;}
      await renderSingleFileSlots(file,'',listStartRev);
    }catch(e){setStatus('Drive 불러오기 실패: '+(e.message||e),'err')}
    finally{if(standard)listingStandard=false;}
  }

  function bootDriveSync(){
    ensureStyles();
    injectButton();
    // Client ID가 이미 저장돼 있으면 앱 시작 때 조용한 재연결을 한 번 시도한다.
    // 실패해도 앱 사용에는 영향 없고, 사용자가 Drive 버튼에서 직접 연결하면 된다.
    setTimeout(trySilentReconnect, 900);
  }

  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',bootDriveSync);
  else bootDriveSync();
})();
