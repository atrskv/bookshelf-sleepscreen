const assert = require('node:assert/strict');

function createFrame(width, height, grey, alpha = 255) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let pixel = 0; pixel < data.length; pixel += 4) {
    data[pixel] = data[pixel + 1] = data[pixel + 2] = grey;
    data[pixel + 3] = alpha;
  }
  return { width, height, data };
}

function assertMonochrome(frame) {
  assert(
    frame.data.every((value, index) =>
      index % 4 === 3 ? value === 255 : value === 0 || value === 255,
    ),
    'Every pixel must be opaque black or white',
  );
}

function replaceGlobal(test, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  test.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  });
}

function createCanvasEnvironment(test) {
  const buffers = [];
  const context = {
    texts: [],
    font: '',
    save() {},
    restore() {},
    fillRect() {},
    drawImage() {},
    putImageData() {},
    measureText(text) {
      return { width: Array.from(text).length * 12 };
    },
    fillText(text) {
      this.texts.push(text);
    },
    getImageData() {
      return createFrame(528, 792, 255);
    },
  };
  const canvas = { width: 528, height: 792, getContext: () => context };
  let svgPromise = Promise.resolve('');

  replaceGlobal(
    test,
    'Image',
    class {
      async decode() {}
    },
  );
  replaceGlobal(test, 'document', {
    createElement(type) {
      assert.equal(type, 'canvas');
      const buffer = {
        width: 0,
        height: 0,
        toDataURL: () => 'data:image/png;base64,AAAA',
      };
      const bufferContext = {
        fillRect() {},
        drawImage(image, x, y, width, height) {
          buffer.drawn = { image, x, y, width, height };
        },
        getImageData() {
          return createFrame(buffer.width, buffer.height, 128);
        },
        putImageData: assertMonochrome,
      };
      buffer.getContext = () => bufferContext;
      buffers.push(buffer);
      return buffer;
    },
  });
  test.mock.method(URL, 'createObjectURL', (blob) => {
    svgPromise = blob.text();
    return 'blob:test';
  });
  test.mock.method(URL, 'revokeObjectURL', () => {});

  return { canvas, context, buffers, getSvg: () => svgPromise };
}

function readCoverPlacement(svg, title) {
  const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `<g data-volume="${escapedTitle}" data-face="front" transform="matrix\\(([^)]+)\\)">[\\s\\S]*?<image ([^>]+)`,
  );
  const match = svg.match(pattern);
  assert(match, `Expected a face-out cover for ${title}`);

  const matrix = match[1].split(' ').map(Number);
  const attributes = match[2];
  const readAttribute = (name) =>
    Number(attributes.match(new RegExp(`(?:^| )${name}="([^"]+)"`))[1]);

  return {
    x: matrix[0] * readAttribute('x') + matrix[4],
    y: matrix[3] * readAttribute('y') + matrix[5],
    width: matrix[0] * readAttribute('width'),
    height: matrix[3] * readAttribute('height'),
  };
}

module.exports = { createFrame, createCanvasEnvironment, readCoverPlacement };
