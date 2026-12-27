/* Original bookshelf layout and monochrome BMP encoder. No runtime dependencies. */
(function (root) {
  'use strict';

  function hash(text) {
    let value = 2166136261;
    for (const character of text) {
      value = Math.imul(value ^ character.codePointAt(0), 16777619);
    }
    return value >>> 0;
  }

  function normalizePath(path) {
    if (typeof path !== 'string' || /[\\\x00-\x1f]/.test(path)) {
      throw Error('Invalid SD path');
    }
    const segments = path.split('/').filter(Boolean);
    if (segments.some((p) => p === '.' || p === '..')) {
      throw Error('Path traversal is not allowed');
    }
    return `/${segments.join('/')}`;
  }

  function joinPath(dir, name) {
    if (!name || /[/\\]/.test(name)) {
      throw Error('Invalid filename');
    }
    return normalizePath(dir + '/' + name);
  }

  function resolveZipPath(base, href) {
    if (!href || /^[a-z]+:|^[/\\]/i.test(href)) {
      throw Error('External EPUB resource');
    }
    const parts = base.split('/').slice(0, -1);
    for (const p of decodeURIComponent(href.split('#')[0]).split('/')) {
      if (p === '..') {
        if (!parts.length) {
          throw Error('EPUB path escapes archive');
        }
        parts.pop();
      } else if (p && p !== '.') {
        parts.push(p);
      }
    }
    return parts.join('/');
  }

  function config(input = {}) {
    const clampNumber = (value, fallback, min, max) =>
      value !== '' && Number.isFinite(Number(value))
        ? Math.max(min, Math.min(max, Number(value)))
        : fallback;
    // Migrate the old image mode, but ignore removed heading/page/style settings.
    const customBackground =
      typeof input.customBackground === 'boolean'
        ? input.customBackground
        : input.backgroundMode === 'image';
    return {
      width: 528,
      height: 792,
      rows: 2,
      root: normalizePath(input.root ?? '/'),
      customBackground,
      backgroundMode: customBackground ? 'image' : 'plain',
      backgroundBrightness: clampNumber(input.backgroundBrightness, 65, 0, 90),
      backgroundContrast: clampNumber(input.backgroundContrast, 100, 50, 180),
      backgroundDataUrl:
        typeof input.backgroundDataUrl === 'string' &&
        /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(input.backgroundDataUrl)
          ? input.backgroundDataUrl
          : '',
    };
  }

  function orderBooks(books, { recent = [], currentPath = '', previous = [] } = {}) {
    const byPath = new Map();
    for (const book of books) {
      try {
        const path = normalizePath(book.path);
        if (!byPath.has(path)) {
          byPath.set(path, book);
        }
      } catch (error) {
        /* Invalid entries never become renderer inputs. */
      }
    }
    const paths = [];
    const seen = new Set();
    const add = (path) => {
      if (typeof path !== 'string' || !path) {
        return;
      }
      try {
        path = normalizePath(path);
      } catch (error) {
        return;
      }
      if (byPath.has(path) && !seen.has(path)) {
        seen.add(path);
        paths.push(path);
      }
    };
    add(currentPath);
    for (const entry of recent) {
      add(typeof entry === 'string' ? entry : entry?.path);
    }
    for (const path of previous) {
      add(path);
    }
    for (const path of byPath.keys()) {
      add(path);
    }
    return paths.map((path) => byPath.get(path));
  }
  const camera = { x: 264, y: 902, z: -5104 };
  const light = { x: -0.06, y: 1, z: -0.09 };
  const project = (p) => {
    const s = -camera.z / (p[2] - camera.z);
    return [camera.x + (p[0] - camera.x) * s, -150 + (camera.y - p[1]) * s];
  };

  // Local book coordinates start at the bottom-left; negative y points toward its top.
  function getVolumeVertices(volume) {
    const cosine = Math.cos(volume.angle);
    const sine = Math.sin(volume.angle);
    const corners = [];
    for (const x of [0, volume.w]) {
      for (const y of [0, -volume.h]) {
        for (const z of [0, volume.d]) {
          corners.push([
            volume.x + x * cosine - y * sine,
            volume.y - x * sine - y * cosine,
            volume.z + z,
          ]);
        }
      }
    }
    return corners;
  }

  // Keep the approved screen positions while placing books at different shelf depths.
  function createUpperShelfPose(x, bottom, width, height, angle = 0) {
    const scale = (bottom + 150) / 529;
    return {
      x: 264 + (x - 264) / scale,
      y: 373,
      z: 5104 * (1 / scale - 1),
      w: width / scale,
      h: height / scale,
      d: 72,
      angle: (angle * Math.PI) / 180,
      labelSize: [width, height],
      artUnits: 1 / scale,
    };
  }

  // Physical slots stay fixed; reading history fills covers first and the stack bottom-up.
  const BOOK_PLACEMENT_ORDER = [0, 8, 1, 2, 3, 6, 5, 4, 7];

  function createBookVolumes(visible) {
    const leanAngle = (8 * Math.PI) / 180;
    const rightCoverX = 336;
    const rightCoverHeight = 232;
    const leaningSpineWidth = 60;
    const leaningFootX = rightCoverX - rightCoverHeight * Math.tan(leanAngle);
    const templates = [
      { ...createUpperShelfPose(50, 356, 164, 232), kind: 'cover' },
      { ...createUpperShelfPose(232, 372, 66, 274), kind: 'spine', binding: 'classic' },
      { ...createUpperShelfPose(304, 362, 64, 252), kind: 'spine', binding: 'jacket', dark: true },
      {
        ...createUpperShelfPose(369 + 213 * Math.sin((12 * Math.PI) / 180), 365, 61, 213, -12),
        kind: 'spine',
        binding: 'paperback',
      },
      { kind: 'stack', x: 57, y: 108, z: 98, w: 166, h: 54, d: 80, angle: 0 },
      { kind: 'stack', dark: true, x: 50, y: 54, z: 84, w: 178, h: 54, d: 96, angle: 0 },
      { kind: 'stack', x: 44, y: 0, z: 70, w: 190, h: 54, d: 110, angle: 0 },
      {
        kind: 'spine',
        binding: 'cloth',
        x: leaningFootX - leaningSpineWidth * Math.cos(leanAngle),
        y: leaningSpineWidth * Math.sin(leanAngle),
        z: 112,
        w: leaningSpineWidth,
        h: rightCoverHeight / Math.cos(leanAngle),
        d: 80,
        angle: leanAngle,
      },
      { kind: 'cover', x: rightCoverX, y: 0, z: 100, w: 150, h: rightCoverHeight, d: 24, angle: 0 },
    ];
    return templates.map((pose, slot) => {
      const book = visible[BOOK_PLACEMENT_ORDER.indexOf(slot)];
      return book
        ? {
            ...pose,
            slot,
            book,
            title: String(
              book.title ||
                book.path
                  .split('/')
                  .pop()
                  .replace(/\.[^.]+$/, ''),
            ),
            author: String(book.author || 'Unknown author'),
            coverDataUrl: book.coverDataUrl || '',
          }
        : null;
    });
  }

  function layout(books, input = {}) {
    const o = config(input);
    const ordered = orderBooks(books);
    const visible = ordered.slice(0, 9);
    const volumes = createBookVolumes(visible);
    const items = BOOK_PLACEMENT_ORDER.map((slot) => volumes[slot])
      .filter(Boolean)
      .map((volume) => {
        const points = getVolumeVertices(volume).map(project);
        const xs = points.map((p) => p[0]);
        const ys = points.map((p) => p[1]);
        return {
          book: volume.book,
          slot: volume.slot,
          kind: volume.kind,
          x: Math.min(...xs),
          y: Math.min(...ys),
          w: Math.max(...xs) - Math.min(...xs),
          h: Math.max(...ys) - Math.min(...ys),
          volume,
        };
      });
    return {
      ...o,
      capacity: 9,
      total: ordered.length,
      items,
      upper: volumes.slice(0, 4),
      lower: volumes.slice(4),
      shelves: [
        { front: 379, base: 373, depth: 350.6 },
        { front: 752, base: 0, depth: 200 },
      ],
    };
  }

  function getCoverPlacement(volume, imageWidth, imageHeight, keepNativeSize = false) {
    // Both face-out covers are upright. Fit directly to the final display grid.
    const [coverWidth, coverHeight] = volume.labelSize || [volume.w, volume.h];
    const origin = project([volume.x, volume.y, volume.z]);
    const scale = (-camera.z / (volume.z - camera.z)) * (volume.artUnits || 1);
    const availableWidth = (coverWidth - 14) * scale;
    const availableHeight = (coverHeight - 6) * scale;
    const ratio = Math.min(availableWidth / imageWidth, availableHeight / imageHeight);
    const width = keepNativeSize
      ? imageWidth
      : Math.max(1, Math.min(Math.floor(availableWidth), Math.round(imageWidth * ratio)));
    const height = keepNativeSize
      ? imageHeight
      : Math.max(1, Math.min(Math.floor(availableHeight), Math.round(imageHeight * ratio)));
    return {
      x: Math.round(origin[0] + 11 * scale + (availableWidth - width) / 2),
      y: Math.round(origin[1] + (-coverHeight + 3) * scale + (availableHeight - height) / 2),
      width,
      height,
      origin,
      scale,
    };
  }

  const definitions = [
    '<defs>',
    '<pattern id="readable-hatch" width="5" height="5" patternUnits="userSpaceOnUse">',
    '<rect width="5" height="5" fill="white"/>',
    '<path d="M -1 4 L 4 -1 M 1 6 L 6 1" stroke="black" stroke-width="1"/>',
    '</pattern>',
    '<pattern id="cast-tone" width="4" height="4" patternUnits="userSpaceOnUse">',
    '<rect width="1" height="1" fill="black"/>',
    '<rect x="2" y="2" width="1" height="1" fill="black"/>',
    '</pattern>',
    '<pattern id="contact-tone" width="2" height="2" patternUnits="userSpaceOnUse">',
    '<rect width="1" height="1" fill="black"/>',
    '</pattern>',
    '<pattern id="side-tone" width="4" height="4" patternUnits="userSpaceOnUse">',
    '<path d="M 0 4 L 4 0" stroke="black" stroke-width="1"/>',
    '</pattern>',
    '</defs>',
  ].join('');

  function renderSvg(books, input = {}, providedContext = null) {
    const plan = layout(books, input);
    const { renderShelfScene, renderShelfEdge } = createSvgRenderer(providedContext);
    const background =
      plan.customBackground && plan.backgroundDataUrl
        ? `<image x="0" y="0" width="528" height="792" href="${plan.backgroundDataUrl}"/>`
        : '';
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" width="528" height="792" viewBox="0 0 528 792" role="img" aria-label="Bookshelf sleep screen">',
      definitions,
      `<rect width="528" height="792" fill="white"/><g data-background="${plan.backgroundMode}">${background}</g>`,
      renderShelfScene(plan.upper, 373, 350.6, 'bss-upper'),
      renderShelfEdge(379),
      renderShelfScene(plan.lower, 0, 200, 'bss-lower'),
      renderShelfEdge(752),
      '</svg>',
    ].join('');
  }

  function createSvgRenderer(providedContext) {
    const context = providedContext || {
      font: '24px Georgia',
      measureText(text) {
        const size = parseFloat(this.font) || 24;
        return { width: Array.from(String(text)).length * size * 0.55 };
      },
    };

    // Attributes are double-quoted: apostrophes can remain literal in XML text.
    const escapeXml = (s) =>
      String(s).replace(
        /[&<>"]/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
      );
    function svgPath(commands, fill = 'none', attributes = '') {
      const stroke = /\bstroke=/.test(attributes) ? '' : ' stroke="black"';
      const strokeWidth = /\bstroke-width=/.test(attributes) ? '' : ' stroke-width="1.3"';
      return `<path d="${commands}" fill="${fill}"${stroke}${strokeWidth} stroke-linejoin="round" ${attributes}/>`;
    }

    function svgRect(x, y, width, height, fill = 'white', attributes = '') {
      const stroke = /\bstroke=/.test(attributes) ? '' : ' stroke="black"';
      const strokeWidth = /\bstroke-width=/.test(attributes) ? '' : ' stroke-width="1.7"';
      return `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${fill}"${stroke}${strokeWidth} ${attributes}/>`;
    }

    function measureText(text, size, family = 'Georgia') {
      context.font = size + 'px ' + family;
      return context.measureText(text).width;
    }

    function fitFontSize(text, width, preferredSize, minimumSize, family = 'Georgia') {
      let size = preferredSize;
      while (size > minimumSize && measureText(text, size, family) > width) {
        size--;
      }

      return size;
    }

    function ellipsize(text, width, size, family = 'Georgia') {
      if (measureText(text, size, family) <= width) return text;
      const ellipsis = '...';
      if (measureText(ellipsis, size, family) > width) return '';
      const characters = Array.from(text);
      let start = 0;
      let end = characters.length;
      while (start < end) {
        const middle = Math.ceil((start + end) / 2);
        const candidate = characters.slice(0, middle).join('').trimEnd() + ellipsis;
        if (measureText(candidate, size, family) <= width) start = middle;
        else end = middle - 1;
      }
      return characters.slice(0, start).join('').trimEnd() + ellipsis;
    }

    function fitLabel(text, width, size, family = 'Georgia') {
      const measuredWidth = measureText(text, size, family);
      if (measuredWidth <= width) return { text, fit: '' };
      // Preserve font height and allow up to 20% narrower letters before truncating.
      const minimumWidthScale = 0.8;
      const fittedText = ellipsize(text, width / minimumWidthScale, size, family);
      const fit =
        measureText(fittedText, size, family) > width
          ? ` textLength="${width}" lengthAdjust="spacingAndGlyphs"`
          : '';
      return { text: fittedText, fit };
    }

    function renderLabelBox(
      x,
      y,
      width,
      height,
      lines,
      { spine = false, dark = false, sans = false } = {},
    ) {
      const family = sans ? 'Arial' : 'Georgia';
      const ink = dark ? 'white' : 'black';
      const rows = lines.map((line) => {
        const preferredSize = line.size ?? (line.title ? (spine ? 25 : 26) : spine ? 18 : 19);
        const minimumSize = line.title ? 22 : 18;
        return {
          text: line.text,
          size: fitFontSize(line.text, width - 6, preferredSize, minimumSize, family),
          lineHeight: line.lineHeight ?? (line.title ? (spine ? 28 : 30) : spine ? 21 : 23),
        };
      });
      const gap = spine ? 3 : 0;
      const totalHeight =
        rows.reduce((total, row) => total + row.lineHeight, 0) + gap * Math.max(0, rows.length - 1);
      let baseline = y + (height - totalHeight) / 2;
      const markup = ['<g data-label-box="true">'];
      for (const row of rows) {
        const { text, fit } = fitLabel(row.text, width - 6, row.size, family);
        markup.push(
          `<text x="${x + width / 2}" y="${baseline + row.lineHeight / 2 + row.size * 0.32}"`,
          ` text-anchor="middle" font-family="${family},serif" font-weight="400"`,
          ` font-size="${row.size}" fill="${ink}"${fit}>${escapeXml(text)}</text>`,
        );
        baseline += row.lineHeight + gap;
      }
      markup.push('</g>');
      return markup.join('');
    }

    function renderClothSpineText(book, width, height) {
      const insetLeft = 10;
      const insetRight = 5;
      const endInset = 36;
      const gap = 4;
      const availableWidth = width - insetLeft - insetRight;
      const availableHeight = height - 2 * endInset;
      const rows = [
        { text: book.title, size: fitFontSize(book.title, availableHeight, 24, 23), min: 23 },
        { text: book.author, size: fitFontSize(book.author, availableHeight, 18, 18), min: 18 },
      ];
      function metrics(row) {
        context.font = row.size + 'px Georgia';
        const m = context.measureText(row.text);
        row.ascent = m.actualBoundingBoxAscent ?? row.size * 0.8;
        row.descent = m.actualBoundingBoxDescent ?? row.size * 0.2;
        row.width = m.width;
      }
      rows.forEach(metrics);
      const total = () => rows.reduce((n, r) => n + r.ascent + r.descent, 0) + gap;
      while (total() > availableWidth && rows.some((r) => r.size > r.min)) {
        const row = rows.find((r) => r.size > r.min);
        row.size--;
        metrics(row);
      }
      for (const row of rows) {
        Object.assign(row, fitLabel(row.text, availableHeight, row.size));
        metrics(row);
      }
      let cursor = -total() / 2;
      let markup = `<g data-spine-safe-area="true" data-inset-left="${insetLeft}" data-inset-right="${insetRight}" data-end-inset="${endInset}" transform="translate(${insetLeft + availableWidth / 2},${-height / 2}) rotate(-90)">`;
      for (const row of rows) {
        const baseline = cursor + row.ascent;
        markup += `<text x="0" y="${baseline}" text-anchor="middle" font-family="Georgia,serif" font-weight="400" font-size="${row.size}" fill="black" data-ink-top="${cursor}" data-ink-bottom="${cursor + row.ascent + row.descent}"${row.fit}>${escapeXml(row.text)}</text>`;
        cursor += row.ascent + row.descent + gap;
      }
      return markup + '</g>';
    }

    function renderShelfEdge(front) {
      const board = svgRect(22, front, 484, 16, 'white');
      if (front === 752) {
        const edge = svgPath(
          `M 24 ${front + 4} H 504`,
          'none',
          'data-continuous-shelf-line="edge"',
        );
        const grain = svgPath(
          `M 37 ${front + 10} Q 150 ${front + 8} 264 ${front + 10} T 491 ${front + 10}`,
          'none',
          'stroke-width="1" data-continuous-shelf-line="wood"',
        );
        return `<g data-front-edge="true" data-clean-end="true">${board}${edge}${grain}</g>`;
      }
      const grain = svgPath(
        `M 24 ${front + 4} H 504 M 37 ${front + 10} q 30 -3 57 0 t 38 0 M 179 ${front + 10} h 55 M 291 ${front + 10} q 36 4 73 0 M 421 ${front + 10} h 62`,
      );
      const supports = svgPath(
        `M 45 ${front + 16} v 13 l 16 -13 M 482 ${front + 16} v 13 l -16 -13`,
      );
      return `<g data-front-edge="true">${board}${grain}${supports}</g>`;
    }

    const polygonPath = (points) => `M ${points.map((p) => p.join(' ')).join(' L ')} Z`;
    const renderPolygon = (points, fill = 'white', extra = '') =>
      svgPath(polygonPath(points.map(project)), fill, extra);
    const renderLineSegment = (a, b, extra = '') =>
      svgPath(`M ${project(a).join(' ')} L ${project(b).join(' ')}`, 'none', extra);
    function convexHull(points) {
      const sortedPoints = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
      const lower = [];
      const upper = [];
      for (const v of sortedPoints) {
        while (lower.length > 1 && cross(lower.at(-2), lower.at(-1), v) <= 0) {
          lower.pop();
        }
        lower.push(v);
      }
      for (const v of sortedPoints.slice().reverse()) {
        while (upper.length > 1 && cross(upper.at(-2), upper.at(-1), v) <= 0) {
          upper.pop();
        }
        upper.push(v);
      }
      return lower.slice(0, -1).concat(upper.slice(0, -1));
    }

    function wrapTitleLines(text, width, maxLines, size, min) {
      const words = String(text || '')
        .trim()
        .replace(/(^|\s)([А-Яа-яЁёA-Za-z]{1,2})\s+(?=\S)/gu, '$1$2\u00a0')
        .split(/[ \t\r\n]+/u);
      if (!words[0]) {
        return [];
      }
      let rows = [];
      for (let fontSize = size; fontSize >= min; fontSize--) {
        rows = [];
        let line = '';
        for (const word of words) {
          const next = line ? line + ' ' + word : word;
          if (line && measureText(next, fontSize) > width) {
            rows.push(line);
            line = word;
          } else {
            line = next;
          }
        }
        if (line) {
          rows.push(line);
        }
        if (rows.length <= maxLines) {
          return rows;
        }
      }
      return [...rows.slice(0, maxLines - 1), rows.slice(maxLines - 1).join(' ')];
    }

    function renderBookFront(volume) {
      const background = svgRect(0, -volume.h, volume.w, volume.h, volume.dark ? 'black' : 'white');
      if (volume.kind === 'spine') return background + renderSpine(volume);
      if (volume.kind === 'cover') return background + renderCover(volume);
      return background + renderStack(volume);
    }

    function renderSpine(volume) {
      const binding = volume.binding || 'cloth';
      let decoration = '';
      if (binding === 'cloth') {
        decoration += svgRect(
          2,
          -volume.h + 2,
          3,
          volume.h - 4,
          'url(#readable-hatch)',
          'stroke="none"',
        );
        for (const y of [-volume.h + 18, -volume.h + 23, -23, -18]) {
          decoration += svgPath(`M 10 ${y} H ${volume.w - 8}`);
        }
        return decoration + renderClothSpineText(volume, volume.w, volume.h);
      }
      if (binding === 'classic') {
        decoration += svgRect(
          7,
          -volume.h + 31,
          volume.w - 14,
          volume.h - 62,
          'none',
          'stroke-width="1"',
        );
        decoration += svgPath(
          `M 11 ${-volume.h + 16} H ${volume.w - 11} M 11 -16 H ${volume.w - 11}`,
        );
      } else if (binding === 'jacket') {
        decoration += svgPath(
          `M 8 ${-volume.h + 18} H ${volume.w - 8} M 8 -19 H ${volume.w - 8}`,
          'none',
          'stroke="white" stroke-width="3"',
        );
      } else {
        decoration += svgPath(
          `M ${volume.w - 5} ${-volume.h + 3} V -3`,
          'none',
          'stroke-width="1"',
        );
      }
      const availableHeight = volume.h - (binding === 'classic' ? 76 : 55);
      const family = binding === 'paperback' ? 'Arial' : 'Georgia';
      const lines = [
        {
          text: volume.title,
          title: true,
          size: fitFontSize(volume.title, availableHeight, 25, 23, family),
        },
        { text: volume.author, size: fitFontSize(volume.author, availableHeight, 18, 18, family) },
      ];
      const labelHeight = Math.max(volume.w - 10, 52);
      const label = renderLabelBox(
        -availableHeight / 2,
        -labelHeight / 2,
        availableHeight,
        labelHeight,
        lines,
        {
          spine: true,
          dark: volume.dark,
          sans: binding === 'paperback',
        },
      );
      return (
        decoration +
        `<g transform="translate(${volume.w / 2},${-volume.h / 2}) rotate(-90)">${label}</g>`
      );
    }

    function renderCover(volume) {
      if (
        volume.coverDataUrl &&
        /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(volume.coverDataUrl)
      ) {
        return renderCoverImage(volume);
      }
      let decoration = svgPath(`M 9 ${-volume.h + 4} Q 6 ${-volume.h / 2} 9 -4`);
      const titleLines = wrapTitleLines(volume.title, volume.w - 38, 3, 26, 22);
      decoration += renderLabelBox(
        18,
        -volume.h + 16,
        volume.w - 32,
        94,
        titleLines.map((text) => ({ text, title: true })),
      );
      const placeholderY = -volume.h + 115;
      const placeholderX = volume.w / 2 + 2;
      decoration += svgRect(placeholderX - 15, placeholderY, 30, 30, 'none', 'stroke-width="1.2"');
      decoration += svgPath(
        `M ${placeholderX - 13} ${placeholderY + 28} L ${placeholderX + 13} ${placeholderY + 2}`,
      );
      const authorLines = wrapTitleLines(volume.author, volume.w - 36, 2, 19, 18);
      return (
        decoration +
        renderLabelBox(
          17,
          -76,
          volume.w - 30,
          55,
          authorLines.map((text) => ({ text })),
        )
      );
    }

    function renderCoverImage(volume) {
      if (volume.book._coverRaster && volume.angle === 0) {
        const raster = volume.book._coverRaster;
        const placement = getCoverPlacement(volume, raster.width, raster.height, true);
        // Undo perspective scaling so finished halftones land on native display pixels.
        const x = (placement.x - placement.origin[0]) / placement.scale;
        const y = (placement.y - placement.origin[1]) / placement.scale;
        const width = placement.width / placement.scale;
        const height = placement.height / placement.scale;
        return [
          `<image x="${x}" y="${y}" width="${width}" height="${height}"`,
          ` preserveAspectRatio="none" style="image-rendering:pixelated" href="${volume.coverDataUrl}"/>`,
        ].join('');
      }
      return [
        `<image x="11" y="${-volume.h + 3}" width="${volume.w - 14}" height="${volume.h - 6}"`,
        ` preserveAspectRatio="xMidYMid meet" href="${volume.coverDataUrl}"/>`,
      ].join('');
    }

    function renderStack(volume) {
      const ink = volume.dark ? 'white' : 'black';
      const pages = svgPath(
        `M 1 ${-volume.h + 3} H ${volume.w - 1} M 1 -3 H ${volume.w - 1}`,
        'none',
        `stroke="${ink}" stroke-width="1"`,
      );
      const lines = [
        {
          text: volume.title,
          title: true,
          size: fitFontSize(volume.title, volume.w - 30, 24, 23),
          lineHeight: 26,
        },
        {
          text: volume.author,
          size: fitFontSize(volume.author, volume.w - 30, 18, 18),
          lineHeight: 20,
        },
      ];
      return (
        pages +
        renderLabelBox(13, -volume.h + 4, volume.w - 26, volume.h - 8, lines, { dark: volume.dark })
      );
    }

    function renderShelfScene(specs, base, depth, id) {
      const floorPoints = [
        [22, base, 0],
        [506, base, 0],
        [506, base, depth],
        [22, base, depth],
      ];
      const floorPath = polygonPath(floorPoints.map(project));
      let markup = `<g data-shelf="${id}"><defs><clipPath id="${id}-floor"><path d="${floorPath}"/></clipPath></defs>`;
      markup += svgPath(floorPath, 'white', 'data-shelf-plane="true"');
      markup += renderLineSegment([32, base, 26], [496, base, 26], 'stroke-width="1"');
      const faces = [];
      const shadows = [];
      const contactShadows = [];
      for (const volume of specs.filter(Boolean)) {
        const rendered = renderBookVolume(volume, base);
        faces.push(...rendered.faces);
        shadows.push(rendered.shadow);
        contactShadows.push(...rendered.contactShadows);
      }
      faces.sort((a, b) => b.z - a.z);
      const shadowLayer = `<g clip-path="url(#${id}-floor)">${shadows.join('')}${contactShadows.join('')}</g>`;
      const books = faces.map((face) => face.art).join('');
      return `${markup}${shadowLayer}${books}</g>`;
    }

    function renderBookVolume(volume, base) {
      const faces = [];
      const contactShadows = [];

      const cosine = Math.cos(volume.angle);
      const sine = Math.sin(volume.angle);
      const toWorldCoordinates = (x, y, z = 0) => [
        volume.x + x * cosine - y * sine,
        volume.y - x * sine - y * cosine,
        volume.z + z,
      ];
      const corners = [];
      for (const x of [0, volume.w]) {
        for (const y of [0, -volume.h]) {
          for (const z of [0, volume.d]) {
            corners.push(toWorldCoordinates(x, y, z));
          }
        }
      }
      const projectedShadow = corners.map((p) => {
        const distance = p[1] - base;
        return project([
          p[0] - (light.x / light.y) * distance,
          base,
          p[2] - (light.z / light.y) * distance,
        ]);
      });
      const shadow = svgPath(
        polygonPath(convexHull(projectedShadow)),
        'url(#cast-tone)',
        `stroke="none" data-cast-shadow="${escapeXml(volume.title)}"`,
      );
      // Only the edge physically resting on the shelf receives a contact shadow.
      if (Math.abs(volume.y - base) < 1e-6 && Math.abs(volume.angle) < 1e-6) {
        const halo = [
          [volume.x + 3, base, volume.z - 18],
          [volume.x + volume.w - 2, base, volume.z - 18],
          [volume.x + volume.w + 2, base, volume.z + volume.d],
          [volume.x + 1, base, volume.z + volume.d],
        ];
        const core = [
          [volume.x + 1, base, volume.z - 5],
          [volume.x + volume.w + 1, base, volume.z - 5],
          [volume.x + volume.w + 1, base, volume.z + volume.d],
          [volume.x + 1, base, volume.z + volume.d],
        ];
        contactShadows.push(
          renderPolygon(
            halo,
            'url(#cast-tone)',
            `stroke="none" data-contact-shadow="${escapeXml(volume.title)}"`,
          ),
        );
        contactShadows.push(
          renderPolygon(
            core,
            'url(#contact-tone)',
            `stroke="none" data-contact-core="${escapeXml(volume.title)}"`,
          ),
        );
      } else if (volume.kind === 'spine') {
        const x = volume.angle > 0 ? volume.x + volume.w * cosine : volume.x;
        contactShadows.push(
          renderPolygon(
            [
              [x - 1.6, base, volume.z - 3],
              [x + 2.2, base, volume.z - 3],
              [x + 2.2, base, volume.z + volume.d + 3],
              [x - 1.6, base, volume.z + volume.d + 3],
            ],
            'url(#contact-tone)',
            `stroke="none" data-contact-shadow="${escapeXml(volume.title)}"`,
          ),
        );
      }
      const isFaceVisible = (normal, localCenter) => {
        const p = toWorldCoordinates(...localCenter);
        return (
          normal[0] * (camera.x - p[0]) +
            normal[1] * (camera.y - p[1]) +
            normal[2] * (camera.z - p[2]) >
          0
        );
      };
      const appendVisibleFace = (name, coords, normal, center) => {
        if (!isFaceVisible(normal, center)) {
          return;
        }
        const points = coords.map((p) => toWorldCoordinates(...p));
        const dark = volume.dark && (volume.kind === 'stack' ? name === 'top' : name !== 'top');
        let faceMarkup = renderPolygon(points, dark ? 'black' : 'white', 'stroke-width="1.2"');
        const lightAmount = normal[0] * light.x + normal[1] * light.y + normal[2] * light.z;
        if (lightAmount <= 0 && !dark) {
          faceMarkup += renderPolygon(
            points,
            'url(#side-tone)',
            'stroke="none" data-unlit-face="true"',
          );
        }
        if (name === 'top' && volume.kind !== 'stack') {
          for (const x of [6, volume.w / 2, volume.w - 6]) {
            faceMarkup += renderLineSegment(
              toWorldCoordinates(x, -volume.h, 3),
              toWorldCoordinates(x, -volume.h, volume.d - 3),
              'stroke-width="1"',
            );
          }
        }
        if (name === 'right' && volume.kind === 'stack') {
          for (let y = -volume.h + 7; y < -5; y += 7) {
            faceMarkup += renderLineSegment(
              toWorldCoordinates(volume.w, y, 3),
              toWorldCoordinates(volume.w, y, volume.d - 3),
              'stroke-width="1"',
            );
          }
        }
        if (name === 'left' && volume.kind === 'cover') {
          faceMarkup += renderLineSegment(
            toWorldCoordinates(0, -volume.h + 5, 4),
            toWorldCoordinates(0, -5, 4),
            'stroke-width="1"',
          );
        }
        faces.push({
          z: points.reduce((sum, p) => sum + p[2], 0) / points.length,
          art: `<g data-volume="${escapeXml(volume.title)}" data-face="${name}">${faceMarkup}</g>`,
        });
      };
      appendVisibleFace(
        'top',
        [
          [0, -volume.h, 0],
          [volume.w, -volume.h, 0],
          [volume.w, -volume.h, volume.d],
          [0, -volume.h, volume.d],
        ],
        [sine, cosine, 0],
        [volume.w / 2, -volume.h, volume.d / 2],
      );
      appendVisibleFace(
        'left',
        [
          [0, 0, 0],
          [0, -volume.h, 0],
          [0, -volume.h, volume.d],
          [0, 0, volume.d],
        ],
        [-cosine, sine, 0],
        [0, -volume.h / 2, volume.d / 2],
      );
      appendVisibleFace(
        'right',
        [
          [volume.w, 0, 0],
          [volume.w, 0, volume.d],
          [volume.w, -volume.h, volume.d],
          [volume.w, -volume.h, 0],
        ],
        [cosine, -sine, 0],
        [volume.w, -volume.h / 2, volume.d / 2],
      );
      const origin = project(toWorldCoordinates(0, 0));
      const scale = -camera.z / (volume.z - camera.z);
      const units = volume.artUnits || 1;
      const label = volume.labelSize
        ? { ...volume, w: volume.labelSize[0], h: volume.labelSize[1] }
        : volume;
      const matrix = [
        scale * cosine * units,
        scale * sine * units,
        -scale * sine * units,
        scale * cosine * units,
        origin[0],
        origin[1],
      ];
      faces.push({
        z: volume.z,
        art: `<g data-volume="${escapeXml(volume.title)}" data-face="front" transform="matrix(${matrix.join(' ')})">${renderBookFront(label)}</g>`,
      });

      return { faces, shadow, contactShadows };
    }

    return { renderShelfScene, renderShelfEdge };
  }

  function monochrome(frame) {
    // Text and line art use a single threshold; no dither noise on their edges.
    for (let pixelOffset = 0; pixelOffset < frame.data.length; pixelOffset += 4) {
      const alpha = frame.data[pixelOffset + 3] / 255;
      const luminance =
        (frame.data[pixelOffset] * 0.299 +
          frame.data[pixelOffset + 1] * 0.587 +
          frame.data[pixelOffset + 2] * 0.114) *
          alpha +
        255 * (1 - alpha);
      const tone = luminance >= 128 ? 255 : 0;
      frame.data[pixelOffset] = frame.data[pixelOffset + 1] = frame.data[pixelOffset + 2] = tone;
      frame.data[pixelOffset + 3] = 255;
    }
    return frame;
  }

  function quantizeImage(
    frame,
    { mode = 'balanced', brightness = 0, contrast = 100, sharpness = 0 } = {},
  ) {
    const values = readLuminance(frame, brightness, contrast);
    if (sharpness > 0) sharpenLuminance(values, frame.width, frame.height, sharpness);
    writeMonochromePixels(frame, values, mode);
    return frame;
  }

  function readLuminance(frame, brightness, contrast) {
    const { width, height, data } = frame;
    const values = new Float32Array(width * height);
    for (let i = 0; i < values.length; i++) {
      const pixelOffset = i * 4;
      const alpha = data[pixelOffset + 3] / 255;
      const luminance =
        (data[pixelOffset] * 0.299 +
          data[pixelOffset + 1] * 0.587 +
          data[pixelOffset + 2] * 0.114) *
          alpha +
        255 * (1 - alpha);
      const adjusted = Math.max(0, Math.min(255, ((luminance - 128) * contrast) / 100 + 128));
      const adjustedBrightness = adjusted + ((255 - adjusted) * brightness) / 100;
      values[i] = adjustedBrightness < 24 ? 0 : adjustedBrightness > 232 ? 255 : adjustedBrightness;
    }
    return values;
  }

  function sharpenLuminance(values, width, height, sharpness) {
    const source = values.slice();
    const amount = Math.min(1, sharpness);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let blur = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = Math.max(0, Math.min(width - 1, x + dx));
            const ny = Math.max(0, Math.min(height - 1, y + dy));
            blur += (source[ny * width + nx] * (dx === 0 ? 2 : 1) * (dy === 0 ? 2 : 1)) / 16;
          }
        }
        const i = y * width + x;
        const edge = source[i] - blur;
        // Enhance real edges gently; leave flat areas and tiny variations alone.
        if (Math.abs(edge) >= 8) {
          values[i] = Math.max(
            0,
            Math.min(255, source[i] + Math.max(-24, Math.min(24, edge * amount))),
          );
        }
      }
    }
  }

  function writeMonochromePixels(frame, values, mode) {
    const { width, height, data } = frame;
    const neighbours = [
      [1, 0],
      [2, 0],
      [-1, 1],
      [0, 1],
      [1, 1],
      [0, 2],
    ];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const value = values[i];
        const tone = value >= 128 ? 255 : 0;
        const pixelOffset = i * 4;
        data[pixelOffset] = data[pixelOffset + 1] = data[pixelOffset + 2] = tone;
        data[pixelOffset + 3] = 255;
        if (mode === 'crisp') {
          continue;
        }
        // Atkinson diffusion is confined to the image, never the text or outlines.
        const error = (value - tone) / 8;
        for (const [dx, dy] of neighbours) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && nx < width && ny < height) {
            values[ny * width + nx] += error;
          }
        }
      }
    }
  }

  function prepareBackground(image, input = {}) {
    const options = config(input);
    const buffer = document.createElement('canvas');
    buffer.width = 528;
    buffer.height = 792;
    const context = buffer.getContext('2d');
    const imageWidth = image.naturalWidth || image.width;
    const imageHeight = image.naturalHeight || image.height;
    const ratio = Math.max(528 / imageWidth, 792 / imageHeight);
    const scaledWidth = imageWidth * ratio;
    const scaledHeight = imageHeight * ratio;
    context.fillStyle = 'white';
    context.fillRect(0, 0, 528, 792);
    context.drawImage(
      image,
      (528 - scaledWidth) / 2,
      (792 - scaledHeight) / 2,
      scaledWidth,
      scaledHeight,
    );
    context.putImageData(
      quantizeImage(context.getImageData(0, 0, 528, 792), {
        brightness: options.backgroundBrightness,
        contrast: options.backgroundContrast,
      }),
      0,
      0,
    );
    return buffer.toDataURL('image/png');
  }

  async function importBackground(file) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 16 * 1024 * 1024) {
      throw Error('Choose a supported image up to 16 MB.');
    }
    const url = URL.createObjectURL(file);
    const image = new Image();
    try {
      image.src = url;
      await image.decode();
      if (image.width * image.height > 32000000) {
        throw Error('Image exceeds 32 megapixels.');
      }
      const scale = Math.min(1, 1024 / image.width, 1024 / image.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext('2d');
      context.fillStyle = 'white';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      let blob;
      for (const quality of [0.86, 0.72, 0.58, 0.44, 0.3]) {
        blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
        if (blob && blob.size <= 220 * 1024) {
          break;
        }
      }
      if (!blob || blob.size > 220 * 1024) {
        throw Error('Could not resize the image for your reader.');
      }
      const savedUrl = URL.createObjectURL(blob);
      const savedImage = new Image();
      try {
        savedImage.src = savedUrl;
        await savedImage.decode();
        return { blob, image: savedImage };
      } finally {
        URL.revokeObjectURL(savedUrl);
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function render(canvas, books, input = {}) {
    const token = (canvas._bookshelfRenderToken || 0) + 1;
    canvas._bookshelfRenderToken = token;
    const plan = layout(books, input);
    const context = canvas.getContext('2d');
    for (const { book, kind, volume } of plan.items) {
      if (kind === 'cover') prepareCoverImage(book, volume);
    }
    let backgroundDataUrl = input.backgroundDataUrl || '';
    if (plan.backgroundMode === 'image' && input.backgroundImage) {
      const key = [plan.backgroundBrightness, plan.backgroundContrast].join(':');
      const image = input.backgroundImage;
      if (image._bssBackgroundKey !== key) {
        image._bssBackgroundData = prepareBackground(image, input);
        image._bssBackgroundKey = key;
      }
      backgroundDataUrl = image._bssBackgroundData;
    }
    const svg = renderSvg(books, { ...input, backgroundDataUrl }, context);
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (canvas._bookshelfRenderToken !== token) {
        return plan;
      }
      canvas.width = plan.width;
      canvas.height = plan.height;
      context.fillStyle = 'white';
      context.fillRect(0, 0, plan.width, plan.height);
      context.drawImage(image, 0, 0);
      context.putImageData(monochrome(context.getImageData(0, 0, plan.width, plan.height)), 0, 0);
    } finally {
      URL.revokeObjectURL(url);
    }
    return plan;
  }

  function prepareCoverImage(book, volume) {
    if (!book.image) {
      return;
    }
    const image = book.image;
    const imageWidth = image.naturalWidth || image.width;
    const imageHeight = image.naturalHeight || image.height;
    const placement = getCoverPlacement(volume, imageWidth, imageHeight);
    const coverKey = ['native', placement.width, placement.height].join(':');
    if (book.coverDataUrl && book._coverKey === coverKey && book._coverSource === image) {
      return;
    }
    const buffer = document.createElement('canvas');
    buffer.width = placement.width;
    buffer.height = placement.height;
    const coverContext = buffer.getContext('2d');
    coverContext.imageSmoothingEnabled = true;
    coverContext.imageSmoothingQuality = 'high';
    coverContext.fillStyle = 'white';
    coverContext.fillRect(0, 0, buffer.width, buffer.height);
    coverContext.drawImage(image, 0, 0, buffer.width, buffer.height);
    coverContext.putImageData(
      quantizeImage(coverContext.getImageData(0, 0, buffer.width, buffer.height), {
        mode: 'balanced',
        contrast: 112,
        sharpness: 0.45,
      }),
      0,
      0,
    );
    book.coverDataUrl = buffer.toDataURL('image/png');
    book._coverKey = coverKey;
    book._coverSource = image;
    book._coverRaster = { width: buffer.width, height: buffer.height };
  }

  function encodeBmp(width, height, rgba) {
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > 4096 ||
      height > 4096 ||
      rgba.length !== width * height * 4
    ) {
      throw Error('Invalid bitmap dimensions');
    }
    const rowStrideBytes = Math.ceil(width / 32) * 4;
    const pixelDataOffset = 62;
    const bytes = new Uint8Array(pixelDataOffset + rowStrideBytes * height);
    const header = new DataView(bytes.buffer);
    bytes[0] = 66;
    bytes[1] = 77;
    header.setUint32(2, bytes.length, true);
    header.setUint32(10, pixelDataOffset, true);
    header.setUint32(14, 40, true);
    header.setInt32(18, width, true);
    header.setInt32(22, height, true);
    header.setUint16(26, 1, true);
    header.setUint16(28, 1, true);
    header.setUint32(34, rowStrideBytes * height, true);
    header.setUint32(38, 2835, true);
    header.setUint32(42, 2835, true);
    header.setUint32(46, 2, true);
    bytes[58] = bytes[59] = bytes[60] = 255;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = (y * width + x) * 4;
        if (rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114 >= 128) {
          bytes[pixelDataOffset + (height - 1 - y) * rowStrideBytes + (x >> 3)] |=
            1 << (7 - (x % 8));
        }
      }
    }
    return bytes;
  }
  const api = {
    version: '1.1.0',
    coverRevision: 'native-covers-first-longer-text',
    hash,
    normalizePath,
    joinPath,
    resolveZipPath,
    config,
    orderBooks,
    layout,
    renderSvg,
    render,
    monochrome,
    quantizeImage,
    prepareBackground,
    importBackground,
    encodeBmp,
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.Bookshelf = api;
  }
})(globalThis);
