// Bridge between the native app and the tzuras hadaf page.
// Native calls ShasDaf.render(payload), ShasDaf.select(line), ShasDaf.showSegment(seg, how).
// The page posts messages to window.webkit.messageHandlers.daf:
//   {type:'layout', lineCount, lines:[{text, segs}]}
//   {type:'help', seg}                   (tap in learn mode: the passage under the finger;
//                                         seg is null when the open passage is tapped again)
//   {type:'select', line}                (tap in mark mode)
// A passage ("segment") is one piece of the Gemara as Sefaria divides it, the unit its English
// translates. It can start and end in the middle of a line.
(function () {
  const MOVE_TOLERANCE = 10;
  const state = { mode: 'learn', lines: [], startLine: null, selected: null, help: null, was: null, rendered: false };   // help: the open passage; was: the one just closed

  function post(msg) {
    try { window.webkit.messageHandlers.daf.postMessage(msg); }
    catch (e) { (window.__dafMessages = window.__dafMessages || []).push(msg); }
  }

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function mainHTML(main) {
    let w = 0, out = [];
    main.forEach(function (seg, s) {
      const hdr = seg[0], text = seg[1];
      if (hdr) out.push('<b class="hdr">' + esc(hdr) + '</b> ');
      String(text || '').split(/\s+/).filter(Boolean).forEach(function (word) {
        out.push('<span class="w" data-w="' + (w++) + '" data-s="' + s + '">' + esc(word) + '</span> ');
      });
    });
    return out.join('');
  }

  function commHTML(list) {
    return (list || []).map(function (c) {
      return c[0] ? '<b class="dh">' + esc(c[0]) + '.</b> ' + esc(c[1]) + ' ' : esc(c[1]) + ' ';
    }).join('');
  }

  // ---- The printed Vilna layout ----
  // When the app has the printed page's layout for this amud (Resources/Layout, made by
  // tools/vilna from the Romm Vilna scans), every printed line is drawn where it is on the page,
  // with the words printed on it, stretched or shrunk to the line's width. So line breaks, column
  // shapes and line numbers match the Gemara on the table.
  // layout: {w, lo, top, main|inner|outer: [[x0, y0, x1, y1, firstWord, endWord], ...]} in scan
  // pixels; word indices count the words of the region's text in order, headers and dibburim
  // hamaschilim included.
  // Version 2 (v: 2, the Oz Vehadar layouts from tools/vilna/build_ov.py + to_app.py) carries the
  // printed words themselves: main [[x0, y0, x1, y1, words, segs, boldIdx]],
  // inner/outer [[x0, y0, x1, y1, words, boldIdx]].

  function splitWords(s) { return String(s || '').split(/\s+/).filter(Boolean); }

  function mainWords(main) {
    const out = [];
    main.forEach(function (seg, s) {
      splitWords(seg[0]).forEach(function (t) { out.push({ t: t, s: s, h: true }); });
      splitWords(seg[1]).forEach(function (t) { out.push({ t: t, s: s, h: false }); });
    });
    return out;
  }

  function commWords(list) {
    const out = [];
    (list || []).forEach(function (c) {
      const dh = splitWords(c[0]);
      dh.forEach(function (t, i) { out.push({ t: i === dh.length - 1 ? t + '.' : t, h: true }); });
      splitWords(c[1]).forEach(function (t) { out.push({ t: t, h: false }); });
    });
    return out;
  }

  function pitch(lines) {
    const ys = lines.map(function (l) { return (l[1] + l[3]) / 2; }).sort(function (a, b) { return a - b; });
    const gaps = [];
    for (let i = 1; i < ys.length; i++) { const g = ys[i] - ys[i - 1]; if (g > 20 && g < 140) gaps.push(g); }
    gaps.sort(function (a, b) { return a - b; });
    return gaps.length ? gaps[Math.floor(gaps.length / 2)] : 60;
  }

  // The middle of a scanned line's box moves with its tall letters (ל) and low ones (ק ן ף), so
  // lines set at those middles look unevenly spaced. A column prints its lines evenly: within each
  // run of lines about one line apart, put them on an even grid fitted to where they were scanned.
  function evenRows(lines) {
    const P = pitch(lines);
    const ys = lines.map(function (l) { return (l[1] + l[3]) / 2; });
    const order = ys.map(function (y, i) { return i; }).sort(function (a, b) { return ys[a] - ys[b]; });
    const out = ys.slice();
    let run = [];
    function flush() {
      if (run.length >= 3) {
        // Least-squares line through (row number, y) for the run.
        const n = run.length;
        let sx = 0, sy = 0, sxx = 0, sxy = 0;
        run.forEach(function (r) { sx += r.k; sy += ys[r.i]; sxx += r.k * r.k; sxy += r.k * ys[r.i]; });
        const d = n * sxx - sx * sx;
        const b = d ? (n * sxy - sx * sy) / d : P, a = (sy - b * sx) / n;
        if (b > P * 0.8 && b < P * 1.25) run.forEach(function (r) { out[r.i] = a + b * r.k; });
      }
      run = [];
    }
    let k = 0, prev = null;
    order.forEach(function (i) {
      if (prev !== null) {
        const g = ys[i] - prev;
        if (g > P * 1.45) { flush(); k = 0; }
        else if (g > P * 0.5) k++;
      }
      run.push({ i: i, k: k });
      prev = ys[i];
    });
    flush();
    return out;
  }

  function renderVilna(host, p) {
    const L = p.layout, width = 720, scale = width / L.w;
    // One type size from the Gemara's steady line spacing; Rashi and Tosafos are set smaller,
    // in proportion, as printed.
    const gemSize = pitch(L.main || []) * scale * 0.74;
    const regions = [
      { key: 'main', words: mainWords(p.main), cls: 'vm', font: 'Vilna', size: gemSize },
      { key: 'inner', words: commWords(p.inner), cls: 'vc', font: 'Rashi', size: gemSize * 0.82 },
      { key: 'outer', words: commWords(p.outer), cls: 'vc', font: 'Rashi', size: gemSize * 0.82 }
    ];
    let bottom = 0;
    const page = document.createElement('div');
    page.className = 'vpage';
    page.style.width = width + 'px';
    const lineEls = [];
    let lastDh = null;     // a dibbur that ended the line before: its period waits for the next line
    function closeDh(d) {
      const h = d.line[d.at];
      if (!/[.:,\u05C3]<\/b>$/.test(h)) d.line[d.at] = h.replace(/<\/b>$/, '.</b>');
      if (d.div) d.div.innerHTML = d.line.join(' ');
    }
    regions.forEach(function (R) {
      const lines = L[R.key] || [];
      lastDh = null;
      let prevBold = false;   // across lines: is the word before a dibbur's?
      if (!lines.length) return;
      const size = R.size;
      const rowY = evenRows(lines);
      lines.forEach(function (l, li) {
        const div = document.createElement('div');
        div.className = 'vl ' + R.cls;
        const cy = (rowY[li] - L.top) * scale;
        div.style.left = ((l[0] - L.lo) * scale) + 'px';
        div.style.width = ((l[2] - l[0]) * scale) + 'px';
        div.style.top = (cy - size * 0.62) + 'px';
        div._cy = cy; div._group = R.key === 'main' ? 'm' : 'c';
        div.style.fontSize = size + 'px';
        div.style.lineHeight = (size * 1.2) + 'px';
        div.style.fontFamily = R.font + ', serif';
        const html = [];
        if (L.v === 2) {
          // Oz Vehadar layout: the line carries its printed words, the Gemara segment of each
          // (main only) and which of them open a passage or a dibbur.
          const ws = l[4], segs = R.key === 'main' ? l[5] : null, bold = R.key === 'main' ? l[6] : l[5];
          ws.forEach(function (t, i) {
            const b = bold.indexOf(i) >= 0;
            if (R.key === 'main') {
              html.push('<span class="w' + (b ? ' hdr' : '') + '" data-s="' + segs[i] + '">' + esc(t) + '</span>');
            } else {
              // Tosafos open each dibbur with its first word in big square letters; the rest of
              // the dibbur is square letters at the comment's height, like all of Rashi's dibbur.
              const cls = R.key === 'outer' ? (prevBold ? 'dh dt' : 'dh d0') : 'dh';
              html.push(b ? '<b class="' + cls + '">' + esc(t) + '</b>' : esc(t));
              prevBold = b;
            }
          });
          // A dibbur hamaschil ends with a period, as printed ("מדרבנן קאמר."), also when it ends a line.
          if (R.key !== 'main') {
            ws.forEach(function (t, i) {
              if (bold.indexOf(i) < 0) {
                if (i === 0 && lastDh) { closeDh(lastDh); }
                lastDh = null;
              } else lastDh = { line: html, at: i };
            });
            if (lastDh && lastDh.at !== ws.length - 1) lastDh = null;
          }
        }
        for (let i = l[4]; L.v !== 2 && i < l[5] && i < R.words.length; i++) {
          const w = R.words[i];
          if (R.key === 'main') {
            html.push('<span class="w' + (w.h ? ' hdr' : '') + '" data-s="' + w.s + '">' + esc(w.t) + '</span>');
          } else {
            html.push(w.h ? '<b class="dh">' + esc(w.t) + '</b>' : esc(w.t));
          }
        }
        if (R.key !== 'main') {
          for (let i = 0; i + 1 < html.length; i++) {
            if (html[i].indexOf('<b class="dh') === 0 && html[i + 1].indexOf('<b class="dh') !== 0) closeDh({ line: html, at: i });
          }
          if (lastDh) lastDh.div = div;
        }
        div.innerHTML = html.join(' ');
        page.appendChild(div);
        lineEls.push(div);
        bottom = Math.max(bottom, cy + size);
      });
    });
    page.style.height = (bottom + 12) + 'px';
    host.appendChild(page);
    // The web app shows this page scaled (a CSS transform); on-screen sizes include that, so undo it.
    const zoom = page.getBoundingClientRect().width / page.offsetWidth || 1;
    const naturals = lineEls.map(function (div) {
      const box = parseFloat(div.style.width);
      div.style.width = 'auto';
      const n = div.getBoundingClientRect().width / zoom;
      div.style.width = box + 'px';
      return n;
    });
    // The type size is a first guess from the line spacing; the print sets its words close.
    // So size each column (the Gemara; Rashi and Tosafos together) to fill its full lines with
    // ordinary spaces, but never so big that a line runs into the next one.
    const commPitch = pitch(L.inner && L.inner.length > 2 ? L.inner : (L.outer || [])) * scale;
    const fit = {
      m: { size: gemSize, cap: pitch(L.main || []) * scale * 1.08, r: [] },
      c: { size: gemSize * 0.82, cap: commPitch * 1.08, r: [] }
    };
    lineEls.forEach(function (div, i) {
      const box = parseFloat(div.style.width), r = box / naturals[i];
      if (r > 0.6 && r < 2.2) fit[div._group].r.push(r);
    });
    Object.keys(fit).forEach(function (g) {
      const F = fit[g], r = F.r.sort(function (a, b) { return a - b; });
      // The lower third of the box/text ratios are the full lines (a paragraph's last line is
      // short and has a big ratio); aim for those to fit with a little room to spare.
      let f = r.length >= 4 ? r[Math.floor(r.length / 3)] / 1.04 : 1;
      f = Math.max(0.85, Math.min(f, F.cap / F.size, 1.6));
      F.f = f; F.size = F.size * f;
    });
    lineEls.forEach(function (div, i) {
      const F = fit[div._group];
      if (F.f === 1) return;
      naturals[i] *= F.f;
      div.style.fontSize = F.size + 'px';
      div.style.lineHeight = (F.size * 1.2) + 'px';
      div.style.top = (div._cy - F.size * 0.62) + 'px';
      bottom = Math.max(bottom, div._cy + F.size);
    });
    page.style.height = (bottom + 12) + 'px';
    // Fit each line to its printed width with one type size for the whole column, as printed:
    // a long line is condensed sideways, a short one gets wider spaces. A line much shorter than
    // its box ends a paragraph and stays as set, from the right.
    lineEls.forEach(function (div, i) {
      const box = parseFloat(div.style.width);
      // Measured unboxed above (scrollWidth misses right-to-left text that overflows to the left).
      const natural = naturals[i];
      const gaps = Math.max(1, div.textContent.trim().split(/\s+/).length - 1);
      if (natural > box) {
        div.style.transformOrigin = 'right center';
        div.style.transform = 'scaleX(' + (box / natural) + ')';
        div.style.width = natural + 'px';
        div.style.left = (parseFloat(div.style.left) - (natural - box)) + 'px';
      } else if (natural > box * 0.6) {
        div.style.wordSpacing = ((box - natural) / gaps) + 'px';
      }
    });
  }

  // ---- The printed page (the Oz Vehadar scan) ----
  // p.scan (Resources/Scans/<id>-scan.json, from tools/vilna/to_scan.py): {img, lo, top, w, h,
  // main: [[x0, y0, x1, y1, words, segs, bold], …], words: {line: [[x0, x1], …]}} in scan pixels.
  // The page is the image; over each Gemara word lies an invisible span.w with its passage, so
  // measuring, taps, the open passage's highlight and marking a line work as on the drawn page.
  // Where the ink gave no word edges for a line, its words share the line by their letters.
  // The picture runs from x0 to x1 on the scan, the margins included; p.margins shows all of it,
  // otherwise the page is the text block (lo to lo + w) and the rest is cut off. Either way the
  // shown width fills the 720 px page. (Older scan files have no x0/x1: the picture is the block.)
  function renderScan(host, p) {
    const S = p.scan, width = 720;
    const x0 = S.x0 == null ? S.lo : S.x0, x1 = S.x1 == null ? S.lo + S.w : S.x1;
    const left = p.margins ? x0 : S.lo, shown = p.margins ? x1 - x0 : S.w;
    const scale = width / shown;
    const page = document.createElement('div');
    page.className = 'vpage spage';
    page.style.width = width + 'px';
    page.style.height = (S.h * scale) + 'px';
    page.style.overflow = 'hidden';
    const img = document.createElement('img');
    img.src = S.img;
    img.alt = '';
    img.draggable = false;
    img.style.left = ((x0 - left) * scale) + 'px';
    img.style.width = ((x1 - x0) * scale) + 'px';
    img.style.height = (S.h * scale) + 'px';
    page.appendChild(img);
    (S.main || []).forEach(function (l, li) {
      const ws = l[4] || [], segs = l[5] || [];
      if (!ws.length) return;
      let spans = S.words && S.words[String(li)];
      if (!spans || spans.length !== ws.length) {
        // Right to left, each word's share of the line by its letters, a letter's room between.
        const total = ws.reduce(function (n, t) { return n + t.length; }, 0) + (ws.length - 1);
        let right = l[2];
        spans = ws.map(function (t, i) {
          const wPx = (l[2] - l[0]) * t.length / total, gap = (l[2] - l[0]) / total;
          const s = [right - wPx, right];
          right -= wPx + (i < ws.length - 1 ? gap : 0);
          return s;
        });
      }
      const top = (l[1] - S.top) * scale, height = Math.max(8, (l[3] - l[1]) * scale);
      ws.forEach(function (t, i) {
        const sp = document.createElement('span');
        sp.className = 'w sw';
        sp.dataset.s = segs[i];
        sp.textContent = t;
        sp.style.left = ((spans[i][0] - left) * scale) + 'px';
        sp.style.width = Math.max(2, (spans[i][1] - spans[i][0]) * scale) + 'px';
        sp.style.top = top + 'px';
        sp.style.height = height + 'px';
        page.appendChild(sp);
      });
    });
    host.appendChild(page);
    return img;
  }

  function measure() {
    const stage = document.getElementById('stage').getBoundingClientRect();
    const words = Array.prototype.slice.call(document.querySelectorAll('span.w'));
    const lines = [];
    words.forEach(function (sp) {
      const b = sp.getBoundingClientRect();
      if (!b.width) return;
      const top = b.top - stage.top;
      let L = null;
      for (let k = lines.length - 1; k >= 0 && k >= lines.length - 3; k--) {
        if (Math.abs(lines[k].top - top) < 5) { L = lines[k]; break; }
      }
      if (!L) { L = { top: top, bottom: b.bottom - stage.top, left: b.left - stage.left, right: b.right - stage.left, words: [], segs: [] }; lines.push(L); }
      L.left = Math.min(L.left, b.left - stage.left);
      L.right = Math.max(L.right, b.right - stage.left);
      L.bottom = Math.max(L.bottom, b.bottom - stage.top);
      L.words.push(sp);
      const s = +sp.dataset.s;
      if (L.segs.indexOf(s) < 0) L.segs.push(s);
    });
    lines.sort(function (a, b) { return a.top - b.top; });
    lines.forEach(function (L, i) { L.words.forEach(function (sp) { sp.dataset.line = i; }); });
    state.lines = lines;
    post({
      type: 'layout',
      lineCount: lines.length,
      lines: lines.map(function (L) {
        return { text: L.words.map(function (sp) { return sp.textContent; }).join(' '), segs: L.segs };
      })
    });
    paint();
  }

  function box(cls, L, pad) {
    const d = document.createElement('div');
    d.className = 'mk ' + cls;
    d.style.left = (L.left - pad) + 'px';
    d.style.width = (L.right - L.left + pad * 2) + 'px';
    d.style.top = (L.top - 1) + 'px';
    d.style.height = (L.bottom - L.top + 2) + 'px';
    return d;
  }

  function paint() {
    const marks = document.getElementById('marks');
    marks.innerHTML = '';
    const lines = state.lines;
    if (!lines.length) return;
    if (state.mode === 'mark' && state.selected != null) {
      // startLine here is the session's first line on this amud: shade from it down to the pick.
      const from = state.startLine != null ? Math.min(state.startLine, state.selected) : state.selected;
      for (let i = from; i <= state.selected; i++) {
        if (lines[i]) marks.appendChild(box(i === state.selected ? 'sel' : 'range', lines[i], 3));
      }
    }
    if (state.mode === 'learn') {
      if (state.startLine != null && lines[state.startLine]) {
        const L = lines[state.startLine];
        const d = box('start', L, 0);
        d.style.top = (L.bottom + 1) + 'px';
        marks.appendChild(d);
      }
      // The open passage, or (faintly) the one just closed, so the eye finds its place again.
      const shown = state.help != null ? state.help : state.was;
      if (shown != null) {
        // On each line, from the passage's first word there to its last.
        const stage = document.getElementById('stage').getBoundingClientRect();
        const seg = String(shown), cls = state.help != null ? 'help' : 'was';
        lines.forEach(function (L) {
          let left = Infinity, right = -Infinity;
          L.words.forEach(function (sp) {
            if (sp.dataset.s !== seg) return;
            const b = sp.getBoundingClientRect();
            left = Math.min(left, b.left - stage.left);
            right = Math.max(right, b.right - stage.left);
          });
          if (right > left) marks.appendChild(box(cls, { left: left, right: right, top: L.top, bottom: L.bottom }, 2));
        });
      }
    }
  }

  // The passage under the finger: the word touched, else the nearest word on the nearest line.
  function segAt(clientX, clientY) {
    const el = document.elementFromPoint(clientX, clientY);
    if (el && el.classList && el.classList.contains('w') && el.dataset.s != null) return +el.dataset.s;
    const line = lineAt(clientX, clientY);
    if (line == null) return null;
    let best = null, bestD = Infinity;
    state.lines[line].words.forEach(function (sp) {
      const b = sp.getBoundingClientRect();
      const d = clientX < b.left ? b.left - clientX : clientX > b.right ? clientX - b.right : 0;
      if (d < bestD) { bestD = d; best = +sp.dataset.s; }
    });
    return best;
  }

  // Brings the open passage into view: 'center' when stepping with the buttons, 'nearest' after
  // a tap (the page may just have been made smaller by the panel that opened).
  function reveal(how) {
    if (state.help == null) return;
    const first = document.querySelector('span.w[data-s="' + state.help + '"]');
    if (first) first.scrollIntoView({ block: how === 'center' ? 'center' : 'nearest', inline: 'nearest', behavior: 'smooth' });
  }

  function lineAt(clientX, clientY) {
    const el = document.elementFromPoint(clientX, clientY);
    if (el && el.classList && el.classList.contains('w') && el.dataset.line != null) return +el.dataset.line;
    // Fall back to the nearest main-text line under the finger.
    const stage = document.getElementById('stage').getBoundingClientRect();
    const x = clientX - stage.left, y = clientY - stage.top;
    let best = null, bestD = 14;
    state.lines.forEach(function (L, i) {
      if (x < L.left - 12 || x > L.right + 12) return;
      const mid = (L.top + L.bottom) / 2, d = Math.abs(mid - y);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }

  // Gestures: a tap opens the passage (learn) or marks the line (mark). A finger that moves is
  // scrolling, and a second finger is a pinch: neither is a tap.
  let press = null;
  // The learning keys (learn mode only), sent to the app instead of scrolling the page:
  // ← → amud, ↑ ↓ passage, space the clock, F focus mode, Esc close / leave focus.
  const KEYS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',
                 ' ': 'space', f: 'focus', F: 'focus', Escape: 'escape' };
  document.addEventListener('keydown', function (e) {
    if (state.mode !== 'learn' || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = KEYS[e.key];
    if (!k) return;
    e.preventDefault();
    if (!e.repeat || k === 'up' || k === 'down') post({ type: 'key', key: k });
  });

  document.addEventListener('pointerdown', function (e) {
    if (!state.rendered || press) { press = null; return; }
    press = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId };
  }, { passive: true });
  document.addEventListener('pointermove', function (e) {
    if (press && (Math.abs(e.clientX - press.x) > MOVE_TOLERANCE || Math.abs(e.clientY - press.y) > MOVE_TOLERANCE)) {
      press = null;
    }
  }, { passive: true });
  function endPress(e, cancelled) {
    if (!press) return;
    const p = press; press = null;
    if (cancelled || Date.now() - p.t > 800) return;
    if (state.mode === 'mark') {
      const line = lineAt(p.x, p.y);
      if (line != null) { state.selected = line; paint(); post({ type: 'select', line: line }); }
    } else {
      const seg = segAt(p.x, p.y);
      if (seg == null) return;
      const before = state.help;
      state.help = seg === state.help ? null : seg;     // tapping the open passage again closes it
      state.was = state.help == null ? before : null;
      paint();
      post({ type: 'help', seg: state.help });
      setTimeout(function () { reveal('nearest'); }, 420);
    }
  }
  document.addEventListener('pointerup', function (e) { endPress(e, false); }, { passive: true });
  document.addEventListener('pointercancel', function (e) { endPress(e, true); }, { passive: true });
  document.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  // The reader is using the daf (a touch, a click, the mouse wheel or trackpad): the app may start a
  // paused clock again (Settings › While learning). At most once every two seconds. Not 'scroll':
  // the app scrolls the page itself (keeping your place when the panel opens or closes).
  // (Scrolling by finger or trackpad in the web view's scroll view is reported by DafWeb.)
  let lastActivity = 0;
  function activity() {
    const now = Date.now();
    if (now - lastActivity < 2000) return;
    lastActivity = now;
    post({ type: 'activity' });
  }
  document.addEventListener('pointerdown', activity, { passive: true });
  document.addEventListener('wheel', activity, { passive: true });

  window.ShasDaf = {
    render: function (p) {
      state.mode = p.mode || 'learn';
      state.startLine = p.startLine == null ? null : p.startLine;
      state.selected = p.selectedLine == null ? null : p.selectedLine;
      state.help = p.helpSeg == null ? null : p.helpSeg;
      state.was = null;
      state.rendered = false;
      document.getElementById('hdrDaf').textContent = p.dafLabel || '';
      document.getElementById('hdrName').textContent = p.masechtaHe || '';
      const host = document.getElementById('daf');
      host.innerHTML = '';
      document.getElementById('marks').innerHTML = '';
      if (!p.main || !p.main.length) {
        host.innerHTML = '<div id="empty">' + esc(p.emptyMessage || 'This amud’s text isn’t in the app yet.') + '</div>';
        state.lines = [];
        post({ type: 'layout', lineCount: 0, lines: [] });
        return;
      }
      if (p.scan) {
        const tokenS = state.renderToken = (state.renderToken || 0) + 1;
        const img = renderScan(host, p);
        // The tap areas are placed by number, so they work at once; only the scroll to the open
        // passage waits for the picture (and gives up waiting after a second).
        state.rendered = true;
        measure();
        let revealed = false;
        const show = function () {
          if (revealed || tokenS !== state.renderToken) return;
          revealed = true; reveal('center');
        };
        if (img.complete) setTimeout(show, 30);
        else { img.onload = img.onerror = function () { setTimeout(show, 30); }; setTimeout(show, 1000); }
        return;
      }
      if (p.layout) {
        const tokenV = state.renderToken = (state.renderToken || 0) + 1;
        Promise.all([
          document.fonts.load('16px Vilna'), document.fonts.load('11px Rashi'), document.fonts.load('16px VilnaBold')
        ]).catch(function () {}).then(function () {
          if (tokenV !== state.renderToken) return;
          renderVilna(host, p);
          setTimeout(function () { state.rendered = true; measure(); reveal('center'); }, 30);
        });
        return;
      }
      const r = dafRenderer(host, {
        contentWidth: '720px', mainWidth: '50%',
        padding: { vertical: '10px', horizontal: '14px' },
        fontFamily: { inner: 'Rashi', outer: 'Rashi', main: 'Vilna' },
        fontSize: { main: '16px', side: '11px' },
        lineHeight: { main: '19px', side: '14.2px' }
      });
      const fontsReady = Promise.all([
        document.fonts.load('16px Vilna'), document.fonts.load('11px Rashi'), document.fonts.load('16px VilnaBold')
      ]).catch(function () {});
      // daf-renderer keeps its sizes in one shared stylesheet rule, so a render that finishes
      // after a newer one would overwrite the newer page's sizes. Only the newest may apply.
      const token = state.renderToken = (state.renderToken || 0) + 1;
      fontsReady.then(function () {
        if (token !== state.renderToken) return;
        // daf-renderer sets which side Rashi goes on only when the amud differs from its last
        // one, and a new renderer starts at "a". The setting lives in a shared stylesheet, so
        // going from a "b" back to an "a" kept Rashi on the wrong side. Always set it.
        r.amud = '';
        r.render(mainHTML(p.main), commHTML(p.inner), commHTML(p.outer), p.amud === 'b' ? 'b' : 'a');
        setTimeout(function () { state.rendered = true; measure(); reveal('center'); }, 60);
      });
    },
    select: function (line) { state.selected = line; paint(); },
    setStart: function (line) { state.startLine = line; paint(); },
    // Opens (highlights) a passage, or none when seg is null.
    // Closing one (seg null) leaves it faintly marked until the next passage or amud.
    showSegment: function (seg, how) {
      if (seg == null && state.help != null) state.was = state.help;
      if (seg != null) state.was = null;
      state.help = seg == null ? null : seg;
      paint(); reveal(how);
    },
    // Where the open (or just closed) passage starts, in page coordinates (they don't change with
    // zoom): the app keeps it at the same spot on screen when the panel resizes the daf.
    anchor: function () {
      const seg = state.help != null ? state.help : state.was;
      if (seg == null) return null;
      const first = document.querySelector('span.w[data-s="' + seg + '"]');
      if (!first) return null;
      const r = first.getBoundingClientRect();
      return { x: r.left + window.scrollX, y: r.top + window.scrollY };
    },
    // Brings the open passage into view (after the app has put the reader's zoom back).
    reveal: function (how) { reveal(how || 'nearest'); },
    lineTop: function (line) { const L = state.lines[line]; return L ? L.top : 0; }
  };
  window.addEventListener('resize', function () { if (state.rendered) setTimeout(measure, 120); });
})();
