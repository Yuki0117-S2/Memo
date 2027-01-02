/* Memo Hub • appearance only. Keep the namespaced key out of data/Drive backups. */
(() => {
  'use strict';
  const root = document.documentElement;
  if (!root.hasAttribute('data-studio')) return;

  const key = 'memoHub.ui.blueprint.v1';
  const device = window.matchMedia('(prefers-color-scheme: dark)');
  const poses = ['books', 'peek', 'pencil', 'lens', 'mail', 'tea'];
  const colors = {
    light: { ink: '#42484c', spot: '#af3b0f' },
    dark: { ink: '#d2d7dc', spot: '#ff995f' }
  };

  function hex(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : '';
  }

  function normalize(data) {
    return {
      mode: ['light', 'dark'].includes(data?.mode) ? data.mode : 'auto',
      ink: hex(data?.ink),
      spot: hex(data?.spot),
      bird: poses.includes(data?.bird) ? data.bird : 'books'
    };
  }

  function read() {
    try {
      return normalize(JSON.parse(localStorage.getItem(key)));
    } catch {
      return normalize();
    }
  }

  // Preserve the selected hex in settings. Adjust only the ink displayed on each paper.
  function printable(value, dark) {
    const rgb = [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16));
    const linear = x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
    const weights = [.2126, .7152, .0722];
    for (let i = 0; i <= 100; i++) {
      const c = rgb.map(v => Math.round(v + ((dark ? 245 : 21) - v) * i / 100));
      const y = c.reduce((v, n, j) => v + weights[j] * linear(n / 255), 0);
      if (dark ? y >= .425 : y <= .149) {
        return '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');
      }
    }
    return dark ? colors.dark.ink : colors.light.ink;
  }

  let settings = read();
  let unsaved = false;
  let updateHome;
  function render(palette = settings) {
    const mode = settings.mode === 'auto' ? (device.matches ? 'dark' : 'light') : settings.mode;
    root.dataset.studioMode = mode;
    for (const tone of ['light', 'dark']) {
      for (const name of ['ink', 'spot']) {
        const value = palette[name] || colors[tone][name];
        root.style.setProperty(`--studio-${tone}-${name}`, printable(value, tone === 'dark'));
      }
    }
    updateHome?.(mode, palette);
  }

  function refresh() {
    if (!unsaved) settings = read();
    render();
  }
  render();
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    try {
      if (event.storageArea !== localStorage) return;
    } catch {
      return;
    }
    unsaved = false;
    refresh();
  });
  window.addEventListener('pageshow', refresh);
  device.addEventListener('change', () => { if (settings.mode === 'auto') render(); });

  if (root.dataset.studio !== 'home') return;

  function save(next) {
    settings = normalize(next);
    try {
      localStorage.setItem(key, JSON.stringify(settings));
      unsaved = false;
    } catch {
      unsaved = true;
    }
    render();
  }

  function mountHome() {
    const el = id => document.getElementById('studio-' + id);
    const opener = el('open');
    const modeButton = el('mode');
    const menu = el('menu');
    const art = el('art');
    if (!opener || !modeButton || !menu || !art) return;

    const all = selector => Array.from(menu.querySelectorAll(selector));
    const swatches = all('input[type=color]');
    const pressed = (button, selected) => button.setAttribute('aria-pressed', String(selected));

    let editing = null;
    updateHome = (mode, palette) => {
      const dark = mode === 'dark';
      el('mode-text').textContent = dark ? '다크 모드' : '라이트 모드';
      modeButton.setAttribute('aria-label', dark ? '라이트 모드로 전환' : '다크 모드로 전환');
      for (const button of all('[data-mode]')) pressed(button, button.dataset.mode === settings.mode);
      for (const button of all('[data-bird]')) pressed(button, button.dataset.bird === settings.bird);
      for (const input of swatches) {
        const name = input.dataset.color;
        const value = palette[name] || colors[mode][name];
        if (input.value !== value) input.value = value;
        const field = el(name + '-hex');
        if (field !== editing) field.value = value.toUpperCase();
      }
      if (art.dataset.pose !== settings.bird) {
        const svg = menu.querySelector(`[data-bird="${settings.bird}"] svg`);
        if (svg) art.replaceChildren(svg.cloneNode(true));
        art.dataset.pose = settings.bird;
      }
      el('warning').hidden = !unsaved;
    };

    // Only a complete draft previews the palette. Keep stored settings intact until commit.
    function typedHex(field) {
      const raw = field.value.trim();
      return hex(raw.startsWith('#') ? raw : '#' + raw);
    }

    function finishHex(cancel = false) {
      if (!editing) return;
      const field = editing;
      editing = null;
      field.removeAttribute('aria-invalid');
      field.setCustomValidity('');
      const value = typedHex(field);
      if (value && !cancel) save({ ...settings, [field.dataset.hex]: value });
      else render();
    }

    for (const field of all('input[data-hex]')) {
      const preview = () => {
        editing = field;
        const value = typedHex(field);
        field.setCustomValidity(value ? '' : '6자리 HEX 색상 코드를 입력하세요. 예시 #8888CC');
        field.setAttribute('aria-invalid', String(!value));
        render(value ? { ...settings, [field.dataset.hex]: value } : settings);
      };
      field.addEventListener('focus', () => field.select());
      field.addEventListener('input', preview);
      field.addEventListener('paste', event => {
        const text = event.clipboardData?.getData('text/plain');
        if (!text) return;
        event.preventDefault();
        field.value = text.trim();
        preview();
      });
      field.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        if (field.reportValidity()) field.blur();
        else field.select();
      });
      field.addEventListener('blur', () => {
        if (editing === field) finishHex();
      });
    }

    function closeMenu(restore = false) {
      if (menu.hidden) return;
      finishHex();
      menu.hidden = true;
      opener.setAttribute('aria-expanded', 'false');
      if (restore) opener.focus({ preventScroll: true });
    }

    opener.addEventListener('click', () => {
      if (!menu.hidden) return closeMenu(true);
      menu.hidden = false;
      opener.setAttribute('aria-expanded', 'true');
      el('close').focus({ preventScroll: true });
    });
    modeButton.addEventListener('click', () => {
      save({ ...settings, mode: root.dataset.studioMode === 'light' ? 'dark' : 'light' });
    });
    for (const input of swatches) {
      const applyPicker = commit => {
        const name = input.dataset.color;
        // Some native pickers change the swatch without blurring the HEX field first.
        const value = hex(input.value);
        if (editing) finishHex(editing.dataset.hex === name);
        settings[name] = value;
        if (commit) save(settings);
        else render();
      };
      input.addEventListener('input', () => applyPicker(false));
      input.addEventListener('change', () => applyPicker(true));
    }
    menu.addEventListener('click', event => {
      const b = event.target.closest('button');
      if (!b) return;
      finishHex();
      if (b.dataset.mode) save({ ...settings, mode: b.dataset.mode });
      if (b.dataset.bird) save({ ...settings, bird: b.dataset.bird });
      if (b === el('reset')) save({ ...settings, ink: '', spot: '', bird: 'books' });
      if (b === el('done')) save(settings);
      if (b === el('done') || b === el('close')) closeMenu(true);
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.isComposing && !menu.hidden && !event.defaultPrevented) {
        event.preventDefault();
        finishHex(true);
        closeMenu(true);
      }
    });
    const outside = event => {
      if (!menu.hidden && !menu.contains(event.target) && !opener.contains(event.target)) closeMenu();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    render();
    el('controls').hidden = false;
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountHome, { once: true });
  else mountHome();
})();
