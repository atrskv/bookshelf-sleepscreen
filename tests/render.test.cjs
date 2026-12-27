const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const bookshelf = require('../bookshelf-sleepscreen.crosspoint-plugin/shelf.js');
const {
  createFrame,
  createCanvasEnvironment,
  readCoverPlacement,
} = require('./helpers/canvas.cjs');

function createCoverBooks() {
  const books = Array.from({ length: 9 }, (_, index) => ({
    path: `/book-${index}.epub`,
    title: `Book ${index}`,
    author: 'Author',
  }));
  books[0].image = { width: 1200, height: 1800 };
  // This aspect ratio exposes rounding errors on the deeper, smaller cover.
  books[1].image = { width: 1330, height: 2197 };
  return books;
}

function createSoftStroke() {
  const frame = createFrame(7, 7, 224);
  for (let row = 0; row < 7; row++) {
    for (let channel = 0; channel < 3; channel++) {
      frame.data[(row * 7 + 3) * 4 + channel] = 144;
    }
  }
  return frame;
}

describe('image processing', () => {
  it('thresholds line art without adding halftone noise', () => {
    const light = bookshelf.monochrome(createFrame(8, 8, 200));
    const dark = bookshelf.monochrome(createFrame(8, 8, 100));
    const transparent = bookshelf.monochrome(createFrame(2, 2, 0, 0));

    assert(light.data.every((value) => value === 255));
    assert(dark.data.every((value, index) => (index % 4 === 3 ? value === 255 : value === 0)));
    assert(transparent.data.every((value) => value === 255));
  });

  it('diffuses image midtones while preserving solid black and white', () => {
    const halftone = bookshelf.quantizeImage(createFrame(32, 32, 128));
    const crisp = bookshelf.quantizeImage(createFrame(32, 32, 128), { mode: 'crisp' });

    assert(halftone.data.some((value, index) => index % 4 !== 3 && value === 0));
    assert(halftone.data.some((value, index) => index % 4 !== 3 && value === 255));
    assert(crisp.data.every((value) => value === 255));

    for (const grey of [0, 255]) {
      const image = bookshelf.quantizeImage(createFrame(8, 8, grey));
      assert(
        image.data.every((value, index) => (index % 4 === 3 ? value === 255 : value === grey)),
      );
    }

    const brightened = bookshelf.quantizeImage(createFrame(8, 8, 0), {
      mode: 'crisp',
      brightness: 90,
    });
    assert(brightened.data.every((value) => value === 255));
  });

  it('sharpens a soft thin stroke without changing flat tones', () => {
    const plain = bookshelf.quantizeImage(createSoftStroke(), { mode: 'crisp' });
    const sharp = bookshelf.quantizeImage(createSoftStroke(), { mode: 'crisp', sharpness: 0.45 });

    for (let row = 0; row < 7; row++) {
      assert.equal(plain.data[(row * 7 + 3) * 4], 255);
      assert.equal(sharp.data[(row * 7 + 3) * 4], 0);
      assert.equal(sharp.data[row * 7 * 4], 255);
    }

    for (const grey of [0, 80, 128, 200, 255]) {
      assert.deepEqual(
        bookshelf.quantizeImage(createFrame(8, 8, grey), { sharpness: 0.45 }),
        bookshelf.quantizeImage(createFrame(8, 8, grey)),
      );
    }
  });
});

describe('cover rendering', () => {
  it('maps each cover PNG pixel to exactly one display pixel', async (test) => {
    const environment = createCanvasEnvironment(test);
    const books = createCoverBooks();
    await bookshelf.render(environment.canvas, books);
    const svg = await environment.getSvg();

    for (const index of [0, 1]) {
      const book = books[index];
      const placement = readCoverPlacement(svg, book.title);
      const raster = book._coverRaster;

      assert(Math.abs(placement.x - Math.round(placement.x)) < 1e-8);
      assert(Math.abs(placement.y - Math.round(placement.y)) < 1e-8);
      assert(Math.abs(placement.width - raster.width) < 1e-8);
      assert(Math.abs(placement.height - raster.height) < 1e-8);
      assert(placement.x >= 0 && placement.x + placement.width <= 528);
      assert(placement.y >= 0 && placement.y + placement.height <= 792);
    }

    for (const buffer of environment.buffers) {
      assert.equal(buffer.drawn.width, buffer.width);
      assert.equal(buffer.drawn.height, buffer.height);
    }
  });

  it('reuses unchanged covers and rebuilds them after source or shelf-position changes', async (test) => {
    const environment = createCanvasEnvironment(test);
    const books = createCoverBooks();

    await bookshelf.render(environment.canvas, books);
    assert.equal(environment.buffers.length, 2);

    await bookshelf.render(environment.canvas, books);
    assert.equal(environment.buffers.length, 2, 'Unchanged covers should use cached pixels');

    books[0].image = { width: 1200, height: 1800 };
    await bookshelf.render(environment.canvas, books);
    assert.equal(environment.buffers.length, 3, 'A new source must replace cached pixels');

    [books[0], books[1]] = [books[1], books[0]];
    await bookshelf.render(environment.canvas, books);
    assert.equal(environment.buffers.length, 5, 'Each position requires its own final image size');
  });
});

describe('heading-free sleep screen', () => {
  it('ends very long titles and authors with an ellipsis', () => {
    const books = Array.from({ length: 9 }, (_, index) => ({
      path: `/long-${index}.epub`,
      title: 'Очень длинное название книги '.repeat(30),
      author: 'Очень длинное имя автора '.repeat(20),
    }));
    const svg = bookshelf.renderSvg(books);
    const labels = [...svg.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map((match) => match[1]);

    assert(labels.length >= 18);
    assert(labels.some((label) => label.endsWith('...')));
    assert(labels.every((label) => label.length < books[0].title.length));
    assert(labels.some((label) => label.startsWith('Очень длинное имя') && label.endsWith('...')));
  });

  it('keeps a readable Picnic title intact and reserves room for all three dots on longer labels', () => {
    const books = Array.from({ length: 3 }, (_, index) => ({
      path: `/text-${index}.epub`,
      title: 'Пикник на обочине',
      author: 'А. и Б. Стругацкие',
    }));
    let activeWidth = 235;
    const context = {
      font: '',
      measureText(text) {
        return { width: text === books[2].title ? activeWidth : Array.from(text).length * 12 };
      },
    };
    const initial = bookshelf.renderSvg(books, {}, context);
    assert(initial.includes('>Пикник на обочине</text>'));
    assert(initial.includes('textLength="192"'));

    activeWidth = 241;
    const beyondLimit = bookshelf.renderSvg(books, {}, context);
    const spineLabel = beyondLimit.match(/<text\b[^>]*textLength="192"[^>]*>([^<]*)<\/text>/);
    assert(spineLabel[1].endsWith('...'), 'Compression must stay within 20%');

    books[2].title = 'Название, которое намного длиннее допустимого';
    activeWidth = 600;
    const shortened = bookshelf.renderSvg(books, {}, context);
    const labels = [...shortened.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map(
      (match) => match[1],
    );
    const truncated = labels.find((label) => label.startsWith('Название') && label.endsWith('...'));
    assert(truncated);
    assert(context.measureText(truncated).width <= 192 / 0.8);
    assert(context.measureText(truncated.slice(0, -3) + 'x...').width > 192 / 0.8);
    assert(context.measureText(truncated).width > 192 / 0.9, 'More letters fit than before');
  });

  it('ignores legacy headings and their former white backing in SVG', () => {
    for (const heading of ["Reader's bookshelf", 'Bookshelf', 'REMOVE_OLD_TITLE']) {
      const svg = bookshelf.renderSvg([], {
        heading,
        customBackground: true,
        backgroundDataUrl: 'data:image/png;base64,AAAA',
      });

      assert.doesNotMatch(svg, /data-heading|width="476"/);
      assert(!svg.includes(`>${heading}</text>`));
    }
    assert.equal(bookshelf.drawHeading, undefined);
  });

  it('does not draw a heading during canvas rendering', async (test) => {
    const environment = createCanvasEnvironment(test);
    await bookshelf.render(environment.canvas, [], { heading: 'REMOVE_OLD_TITLE' });

    const svg = await environment.getSvg();
    assert.deepEqual(environment.context.texts, []);
    assert.doesNotMatch(svg, /REMOVE_OLD_TITLE|data-heading/);
  });
});

describe('background rendering', () => {
  it('bounds image adjustments and migrates background preferences', () => {
    const options = bookshelf.config({
      backgroundBrightness: 999,
      backgroundContrast: 0,
      backgroundMode: 'unsafe',
    });

    assert.equal(options.backgroundBrightness, 90);
    assert.equal(options.backgroundContrast, 50);
    assert.equal(options.backgroundMode, 'plain');
    assert.equal(bookshelf.config({ backgroundMode: 'paper' }).customBackground, false);
    assert.equal(bookshelf.config({ backgroundMode: 'image' }).customBackground, true);
    assert.equal(
      bookshelf.config({ customBackground: false, backgroundMode: 'image' }).customBackground,
      false,
    );
  });

  it('places a validated embedded background behind the books', () => {
    const image = 'data:image/png;base64,AAAA';
    const books = [{ path: '/book.epub', title: 'Книга', author: 'Автор' }];
    const svg = bookshelf.renderSvg(books, {
      heading: 'REMOVED_TITLE',
      customBackground: true,
      backgroundDataUrl: image,
    });

    assert(svg.includes(`href="${image}"`));
    assert(svg.indexOf('data-background="image"') < svg.indexOf('data-shelf="bss-upper"'));
    assert.doesNotMatch(svg, /REMOVED_TITLE|width="476"/);

    const remoteBackground = bookshelf.renderSvg([], {
      backgroundMode: 'image',
      backgroundDataUrl: 'https://remote.example/photo.png',
    });
    assert.doesNotMatch(remoteBackground, /remote\.example/);
  });

  it('rejects unsupported or oversized uploads before decoding an image', async () => {
    await assert.rejects(
      bookshelf.importBackground({ type: 'image/svg+xml', size: 10 }),
      /supported image/,
    );
    await assert.rejects(
      bookshelf.importBackground({ type: 'image/png', size: 20 * 1024 * 1024 }),
      /16/,
    );
  });
});
