# Bookshelf Sleepscreen

A bookshelf sleep screen for CrossPoint 2.0. Shows up to nine books with covers, titles and authors.

The last opened book sits face-out at the top left. The next book in the shelf order sits at the bottom right. The upper spines fill next, followed by the left stack from bottom to top. The ninth book leans against the bottom-right cover. Missing books leave empty spaces.

## Showcase

<p>
  <img src="attachments/bookshelf-on-device.png" alt="Bookshelf sleep screen on an Xteink X3" width="400">
</p>

The same shelf with two different backgrounds. Upload your own image under **Custom background**, then adjust **Brightness** and **Contrast** to suit it.

<p>
  <img src="attachments/bookshelf-damask.png" alt="Bookshelf sleep screen with a light damask background" width="300">
  <img src="attachments/bookshelf-floral.png" alt="Bookshelf sleep screen with a dark floral background" width="300">
</p>

## Install

1. Copy the contents of `bookshelf-sleepscreen.crosspoint-plugin` to `/.crosspoint/plugins/bookshelf-sleepscreen/` on the SD card. Keep `config.json` and `background-*.jpg` when updating.
2. Restart the reader, open File Transfer and visit its web interface.
3. Open Plugins → Bookshelf Sleepscreen. Reload the page without cache after an update.

## Use

- **Book folder** lets you show just part of your library. Choose a folder with the books you want on the shelf; its subfolders are included too. Your last opened book still appears at the top left, even if you are reading from a different folder.
- **Refresh library** reads your books and history, then updates the preview.
- **Custom background** lets you choose an image and adjust Brightness and Contrast.
- **Save sleep screen** saves the image and settings to your reader.

Exit File Transfer and put the reader to sleep. If the shelf does not appear, select Settings → Display → Sleep Screen → Custom.

After reading another book, reopen the plugin, click Refresh library, then Save sleep screen. The sleep screen does not update automatically.

EPUB metadata and covers are cached in your browser. Refresh still checks files and reading history; changed files are detected by path and size. Hold Shift while clicking Refresh library to reread the EPUBs, including replacements with the same filename and size.

Before replacing `/sleep.bmp`, the plugin saves a copy as `/bookshelf-backup-TIMESTAMP.bmp`. Backups stay on the SD card until you delete them.

## Tests

Requires Node.js 20+. No dependencies to install.

```sh
node --test tests/*.test.cjs
```
