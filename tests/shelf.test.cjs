const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const bookshelf = require('../bookshelf-sleepscreen.crosspoint-plugin/shelf.js');
const books = Array.from({ length: 101 }, (_, i) => ({
  path: `/Books/${i}.epub`,
  title: `Книга ${i}`,
  author: 'Автор',
}));

describe('reading order and capacity', () => {
  it('fills only the available books in the requested order for every count from zero to nine', () => {
    const placementOrder = [0, 8, 1, 2, 3, 6, 5, 4, 7];

    for (let count = 0; count <= 9; count++) {
      const available = books.slice(0, count);
      const plan = bookshelf.layout(available);

      assert.equal(plan.items.length, count, `Expected exactly ${count} books`);
      assert.deepEqual(
        plan.items.map((item) => item.slot),
        placementOrder.slice(0, count),
      );
      assert.deepEqual(
        plan.items.map((item) => item.book.path),
        available.map((book) => book.path),
      );
      assert.equal(plan.items.filter((item) => item.kind === 'cover').length, Math.min(count, 2));
      assert.equal(
        plan.lower.some((volume) => volume?.slot === 7),
        count === 9,
      );
      const svg = bookshelf.renderSvg(available);
      assert.equal((svg.match(/data-face="front"/g) || []).length, count);
    }

    const eightBooks = bookshelf.layout(books.slice(0, 8));
    assert.deepEqual(
      eightBooks.upper.map((volume) => volume.book),
      [books[0], books[2], books[3], books[4]],
    );
    assert.equal(eightBooks.lower.find((volume) => volume?.kind === 'cover').book, books[1]);
  });

  it('builds the left stack from the shelf upward without gaps', () => {
    for (let count = 6; count <= 9; count++) {
      const stack = bookshelf
        .layout(books.slice(0, count))
        .items.filter((item) => item.kind === 'stack')
        .sort((first, second) => first.volume.y - second.volume.y);

      assert.equal(stack.length, Math.min(count - 5, 3));
      assert.equal(stack[0].volume.y, 0, 'The first stacked book must rest on the shelf');
      for (let index = 0; index < stack.length; index++) {
        assert.equal(stack[index].book, books[index + 5]);
        if (index > 0) {
          const below = stack[index - 1].volume;
          assert.equal(stack[index].volume.y, below.y + below.h);
        }
      }
    }
  });

  it('only nine most recent books are shown, with the current cover top-left', () => {
    const plan = bookshelf.layout(books, { page: 9999 });
    assert.equal(plan.items[0].book, books[0]);
    assert.equal(plan.items[0].kind, 'cover');
    assert.deepEqual(
      plan.items.map((i) => i.book.path),
      books.slice(0, 9).map((b) => b.path),
    );
    assert.equal(plan.total, 101);
    assert.equal(plan.capacity, 9);
    assert.equal(new Set(plan.items.map((i) => i.book.path)).size, 9);
    for (const item of plan.items) {
      assert.ok(item.x >= 20 && item.x + item.w <= 508);
      assert.ok(item.y >= 80 && item.y + item.h < 752);
    }
    const promoted = bookshelf.orderBooks(books, {
      currentPath: books[100].path,
      previous: books.map((b) => b.path),
    });
    assert.equal(bookshelf.layout(promoted).items[0].book, books[100]);
  });

  it('opening an old book moves it to the front, shifts every slot, and never duplicates', () => {
    const first = bookshelf.orderBooks(books, {
      currentPath: books[7].path,
      recent: [books[7], books[2], books[7]],
      previous: [books[2].path, books[1].path],
    });
    assert.deepEqual(first.slice(0, 3), [books[7], books[2], books[1]]);
    const next = bookshelf.orderBooks(first, {
      currentPath: books[1].path,
      recent: [books[1], books[7], books[2]],
      previous: first.map((b) => b.path),
    });
    assert.deepEqual(next.slice(0, 3), [books[1], books[7], books[2]]);
    assert.equal(new Set(next.map((b) => b.path)).size, books.length);
    const plan = bookshelf.layout(next);
    assert.equal(plan.items[0].book, books[1]);
    assert.equal(plan.items[1].book, books[7]);
    assert.equal(plan.items[2].book, books[2]);
  });

  it('deleted paths and malformed history do not create phantom or duplicate books', () => {
    const ordered = bookshelf.orderBooks([books[0], books[1], books[0]], {
      currentPath: '/deleted.epub',
      recent: [{ path: '/../bad' }, books[1], books[1]],
      previous: [null, books[0].path],
    });
    assert.deepEqual(ordered, [books[1], books[0]]);
  });

  it('empty library and removed configuration fields', () => {
    assert.equal(bookshelf.layout([]).items.length, 0);
    assert.equal(bookshelf.config({ rows: 99 }).rows, 2);
    const o = bookshelf.config({
      heading: "Reader's bookshelf",
      page: 12,
      backgroundFit: 'contain',
      coverMode: 'crisp',
      backgroundMode: 'paper',
    });
    for (const key of ['heading', 'page', 'backgroundFit', 'coverMode']) assert(!(key in o));
    assert.equal(o.customBackground, false);
    assert.equal(o.backgroundMode, 'plain');
    const plan = bookshelf.layout(books, { page: 12 });
    assert(!('page' in plan) && !('pages' in plan));
  });
});

describe('bookshelf geometry and SVG', () => {
  it('leaning book touches in depth while leaving the whole front cover unobscured', () => {
    const plan = bookshelf.layout(books);
    const leaningBook = plan.items.find((i) => i.slot === 7);
    const faceOutBook = plan.items.find((i) => i.slot === 8);
    const frontLeft = 264 + ((faceOutBook.volume.x - 264) * 5104) / (5104 + faceOutBook.volume.z);
    assert.ok(leaningBook.x + leaningBook.w < frontLeft);
    assert.ok(leaningBook.volume.angle > 0);
    assert.ok(
      leaningBook.volume.z > faceOutBook.volume.z &&
        leaningBook.volume.z < faceOutBook.volume.z + faceOutBook.volume.d,
    );
    const cosine = Math.cos(leaningBook.volume.angle);
    const sine = Math.sin(leaningBook.volume.angle);
    const contactPoint = [
      leaningBook.volume.x + leaningBook.volume.w * cosine + leaningBook.volume.h * sine,
      leaningBook.volume.y - leaningBook.volume.w * sine + leaningBook.volume.h * cosine,
    ];
    assert.ok(
      Math.abs(contactPoint[0] - faceOutBook.volume.x) < 1e-8 &&
        Math.abs(contactPoint[1] - faceOutBook.volume.h) < 1e-8,
    );
    const stack = plan.items.find((i) => i.slot === 6);
    assert.ok(stack.x + stack.w + 8 < leaningBook.x);
  });

  it('SVG keeps book metadata safe, authors on spines, contact shadows and real covers', () => {
    const image = 'data:image/png;base64,AAAA';
    const demo = books.slice(0, 9).map((b) => ({ ...b, coverDataUrl: image }));
    demo[0].title = "Reader's <Book> & pages";
    const svg = bookshelf.renderSvg(demo, { heading: 'REMOVE_THIS_HEADING' });
    assert.ok(svg.includes("Reader's &lt;Book&gt; &amp; pages"));
    assert(!svg.includes('REMOVE_THIS_HEADING') && !svg.includes('data-heading'));
    assert.equal((svg.match(/<image /g) || []).length, 2);
    assert.ok(svg.includes('data-contact-shadow="Книга 8"'));
    assert.ok(!svg.includes('foreignObject') && !svg.includes('<script'));
    assert.ok(svg.includes('Автор'));
    assert.equal(
      (bookshelf.renderSvg(books.slice(0, 9)).match(/<text /g) || []).length >= 18,
      true,
    );
  });
});

describe('safe file paths', () => {
  it('SD paths reject traversal and malformed filenames', () => {
    assert.equal(bookshelf.normalizePath('//Books///Русские/'), '/Books/Русские');
    for (const path of ['/../Books', '/Books/./x', '/Books\\x', '/Books\0x'])
      assert.throws(() => bookshelf.normalizePath(path));
    assert.throws(() => bookshelf.joinPath('/Books', '../secret'));
    assert.equal(bookshelf.joinPath('/Books', 'a & b.epub'), '/Books/a & b.epub');
  });

  it('EPUB resource resolution is relative to OPF', () => {
    assert.equal(
      bookshelf.resolveZipPath('OEBPS/content.opf', '../Images/a%20b.jpg'),
      'Images/a b.jpg',
    );
    for (const href of ['../../x', 'https://example.com/a', '/outside'])
      assert.throws(() => bookshelf.resolveZipPath('OEBPS/content.opf', href));
  });
});

describe('BMP encoding', () => {
  it('BMP encodes bottom-up rows, palette, MSB order and 4-byte padding', () => {
    const rgba = new Uint8Array(3 * 2 * 4).fill(255);
    // top black-white-black; bottom white-black-white
    for (const p of [0, 2, 4]) rgba.fill(0, p * 4, p * 4 + 3);
    const bitmap = bookshelf.encodeBmp(3, 2, rgba);
    const header = new DataView(bitmap.buffer);
    assert.equal(String.fromCharCode(...bitmap.slice(0, 2)), 'BM');
    assert.equal(header.getUint32(10, true), 62);
    assert.equal(header.getUint16(28, true), 1);
    assert.equal(header.getUint32(2, true), 70);
    assert.equal(bitmap[62], 0b10100000);
    assert.equal(bitmap[66], 0b01000000);
    assert.deepEqual([...bitmap.slice(63, 66)], [0, 0, 0]);
    assert.deepEqual([...bitmap.slice(54, 62)], [0, 0, 0, 0, 255, 255, 255, 0]);
    assert.throws(() => bookshelf.encodeBmp(3, 2, new Uint8Array(1)));
  });

  it('X3 output remains small enough for firmware event download cap', () => {
    assert.equal(bookshelf.encodeBmp(528, 792, new Uint8Array(528 * 792 * 4)).length, 53918);
  });
});
