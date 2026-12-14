localforage.config({
  name: 'OfflineReaderDB',
  storeName: 'books_store'
});

const MAX_COMIC_CACHE = 5; // Tối ưu an toàn cho 3GB RAM trên iPhone 7 Plus
let library = [];
let currentBook = null;
let currentZip = null;
let comicPages = [];
let pageUrlCache = new Map();
let currentPageIndex = 0;
let epubBook = null;
let epubRendition = null;
let currentThemeIndex = 0;
let isOpeningBook = false;

const epubThemes = [
  { bg: '#ffffff', color: '#111111' },
  { bg: '#f4ecd8', color: '#3b2e20' },
  { bg: '#121212', color: '#d0d0d0' }
];
let epubFontSize = 100;

document.addEventListener('DOMContentLoaded', async () => {
  try {
    await loadLibrary();
  } catch (e) {
    console.error('Lỗi tải thư viện:', e);
  }
  setupUniversalFileInput();
});

// Tự động kiểm tra khi người dùng thoát app và quay lại
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && currentBook) {
    // Nếu iOS đã thu hồi currentZip trong lúc chạy nền, tự động nạp lại âm thầm
    if (currentBook.type === 'cbz' && !currentZip) {
      await openBook(currentBook.id, true);
    }
  }
});

async function loadLibrary() {
  const saved = await localforage.getItem('library_meta');
  library = Array.isArray(saved) ? saved : [];
  renderLibrary();
}

async function saveLibraryMeta() {
  await localforage.setItem('library_meta', library);
}

function setupUniversalFileInput() {
  const inputs = document.querySelectorAll('input[type="file"]');
  inputs.forEach((input) => {
    input.setAttribute(
      'accept',
      '.cbz,.zip,.epub,application/epub+zip,application/zip,application/x-cbz,application/octet-stream'
    );
    input.onchange = async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      await handleIncomingFiles(files);
      input.value = '';
    };
  });
}

window.handleFileSelect = async function (e) {
  const files = Array.from(e?.target?.files || e || []);
  if (files.length) await handleIncomingFiles(files);
};
window.handleFiles = window.handleFileSelect;

async function handleIncomingFiles(files) {
  showLoading(true, `Đang nạp ${files.length} tệp...`);
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      showLoading(true, `Đang xử lý (${i + 1}/${files.length}): ${file.name}`);
      await new Promise((r) => setTimeout(r, 40));
      try {
        await importSingleFileFast(file);
      } catch (err) {
        console.error('Lỗi nạp tệp:', file.name, err);
        alert(`Không thể đọc "${file.name}": ${err.message || 'Tệp không hợp lệ'}`);
      }
    }
    await saveLibraryMeta();
    renderLibrary();
  } finally {
    showLoading(false);
  }
}

async function importSingleFileFast(file) {
  const nameLower = file.name.toLowerCase();
  const isEpub = nameLower.endsWith('.epub');
  const isComic = nameLower.endsWith('.cbz') || nameLower.endsWith('.zip');
  if (!isEpub && !isComic) {
    throw new Error('Chỉ hỗ trợ định dạng .cbz, .zip hoặc .epub');
  }

  const id = 'book_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  const title = file.name.replace(/\.(cbz|zip|epub)$/i, '');
  let coverDataUrl = '';
  let totalPages = 0;

  // Chuyển sang Blob chuẩn để Safari iOS 15 đọc từng phần (slice) cực nhanh, không tràn RAM
  const fileBlob = new Blob([await file.arrayBuffer()], { type: file.type || 'application/octet-stream' });

  if (isComic) {
    const zip = await JSZip.loadAsync(fileBlob);
    const imageEntries = Object.keys(zip.files)
      .filter((name) => !zip.files[name].dir && /\.(jpe?g|png|webp|gif)$/i.test(name) && !name.startsWith('__MACOSX'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    totalPages = imageEntries.length;
    if (totalPages === 0) throw new Error('Không tìm thấy ảnh bên trong tệp CBZ');

    const firstBlob = await zip.files[imageEntries[0]].async('blob');
    coverDataUrl = await createCompressedThumbnail(firstBlob, 300);
  } else if (isEpub) {
    try {
      const tempBook = ePub(fileBlob);
      await tempBook.ready;
      const coverUrl = await tempBook.coverUrl();
      if (coverUrl) {
        const res = await fetch(coverUrl);
        const coverBlob = await res.blob();
        coverDataUrl = await createCompressedThumbnail(coverBlob, 300);
      }
      tempBook.destroy();
    } catch (e) {
      console.warn('Bỏ qua ảnh bìa EPUB:', e);
    }
  }

  await localforage.setItem(id + '_blob', fileBlob);

  library.unshift({
    id,
    title,
    type: isEpub ? 'epub' : 'cbz',
    cover: coverDataUrl,
    currentPage: 0,
    totalPages: totalPages || 1,
    addedAt: Date.now()
  });
}

function createCompressedThumbnail(blob, maxWidth = 300) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxWidth / (img.width || maxWidth));
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
        URL.revokeObjectURL(url);
        resolve(dataUrl);
      } catch (err) {
        URL.revokeObjectURL(url);
        resolve('');
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve('');
    };
    img.src = url;
  });
}

function renderLibrary() {
  const grid =
    document.getElementById('library-grid') ||
    document.getElementById('book-list') ||
    document.getElementById('books-grid') ||
    document.querySelector('.book-grid');
  if (!grid) return;

  if (library.length === 0) {
    grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:48px 16px;color:#888;">Chưa có sách. Nhấn nút <b>+</b> để thêm tệp .cbz hoặc .epub</div>`;
    return;
  }

  grid.innerHTML = library
    .map((book) => {
      const progressText = book.type === 'cbz' ? `${book.currentPage + 1}/${book.totalPages}` : 'EPUB';
      const coverHtml = book.cover
        ? `<img src="${book.cover}" alt="" loading="lazy" style="width:100%;height:100%;object-fit:cover;display:block;" />`
        : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;padding:12px;text-align:center;background:#222;color:#eee;font-size:13px;font-weight:600;">${escapeHtml(book.title)}</div>`;

      return `
        <div class="book-card" data-id="${book.id}" onclick="openBook('${book.id}')" style="cursor:pointer;user-select:none;">
          <div style="aspect-ratio:2/3;border-radius:8px;overflow:hidden;background:#1c1c1e;box-shadow:0 2px 8px rgba(0,0,0,0.25);">
            ${coverHtml}
          </div>
          <div style="margin-top:6px;font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(book.title)}</div>
          <div style="font-size:11px;color:#8e8e93;margin-top:2px;">${progressText}</div>
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('.book-card').forEach((card) => {
    let pressTimer = null;
    card.addEventListener(
      'touchstart',
      () => {
        pressTimer = setTimeout(() => {
          deleteBookById(card.getAttribute('data-id'));
        }, 650);
      },
      { passive: true }
    );
    card.addEventListener('touchend', () => clearTimeout(pressTimer));
    card.addEventListener('touchmove', () => clearTimeout(pressTimer));
  });
}

async function deleteBookById(id) {
  const book = library.find((b) => b.id === id);
  if (!book) return;
  if (!confirm(`Xóa "${book.title}" khỏi thư viện?`)) return;

  library = library.filter((b) => b.id !== id);
  await localforage.removeItem(id + '_blob');
  await localforage.removeItem(id + '_data');
  await saveLibraryMeta();
  renderLibrary();
}

// Mở đọc sách nhanh (Hỗ trợ cả mở mới và khôi phục phiên khi thoát app quay lại)
async function openBook(id, silent = false) {
  if (isOpeningBook) return;
  const book = library.find((b) => b.id === id);
  if (!book) return;

  isOpeningBook = true;
  if (!silent) showLoading(true, 'Đang mở truyện...');

  try {
    // Nhường 30ms để giao diện hiện chữ "Đang mở truyện..." mượt mà trước khi đọc đĩa
    await new Promise((r) => setTimeout(r, 30));

    currentBook = book;
    clearComicRamCache();

    let rawData = (await localforage.getItem(id + '_blob')) || (await localforage.getItem(id + '_data'));
    if (!rawData) {
      alert('Không tìm thấy dữ liệu tệp trong bộ nhớ.');
      return;
    }

    // Đảm bảo dữ liệu luôn ở dạng Blob để JSZip đọc phân mảnh siêu nhanh trên iOS 15
    const fileBlob = rawData instanceof Blob ? rawData : new Blob([rawData], { type: 'application/octet-stream' });

    document.getElementById('library-view')?.style.setProperty('display', 'none');
    document.getElementById('reader').style.display = 'block';

    if (book.type === 'cbz') {
      document.getElementById('comic-view').style.display = 'flex';
      document.getElementById('epub-view').style.display = 'none';
      const epubCtrl = document.getElementById('epub-controls');
      if (epubCtrl) epubCtrl.style.display = 'none';

      currentZip = await JSZip.loadAsync(fileBlob);
      comicPages = Object.keys(currentZip.files)
        .filter((name) => !currentZip.files[name].dir && /\.(jpe?g|png|webp|gif)$/i.test(name) && !name.startsWith('__MACOSX'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

      book.totalPages = comicPages.length;
      currentPageIndex = Math.min(book.currentPage || 0, comicPages.length - 1);
      await showComicPage(currentPageIndex);
    } else {
      document.getElementById('comic-view').style.display = 'none';
      document.getElementById('epub-view').style.display = 'block';
      const epubCtrl = document.getElementById('epub-controls');
      if (epubCtrl) epubCtrl.style.display = 'flex';

      const epubArea = document.getElementById('epub-area');
      epubArea.innerHTML = '';
      epubBook = ePub(fileBlob);
      epubRendition = epubBook.renderTo('epub-area', {
        width: '100%',
        height: '100%',
        flow: 'paginated'
      });
      await epubRendition.display(book.lastCfi || undefined);
      epubRendition.on('relocated', (location) => {
        book.lastCfi = location.start.cfi;
        saveLibraryMeta();
      });
    }
  } catch (err) {
    console.error('Lỗi khi mở sách:', err);
    alert('Không thể mở tệp này: ' + (err.message || 'Lỗi bộ nhớ Safari'));
    closeReader();
  } finally {
    isOpeningBook = false;
    showLoading(false);
  }
}

async function getComicPageUrl(index) {
  if (!currentZip || index < 0 || index >= comicPages.length) return null;
  if (pageUrlCache.has(index)) return pageUrlCache.get(index);

  const blob = await currentZip.files[comicPages[index]].async('blob');
  const url = URL.createObjectURL(blob);
  pageUrlCache.set(index, url);

  if (pageUrlCache.size > MAX_COMIC_CACHE) {
    let farthestKey = null;
    let maxDist = -1;
    for (const key of pageUrlCache.keys()) {
      const dist = Math.abs(key - index);
      if (dist > maxDist) {
        maxDist = dist;
        farthestKey = key;
      }
    }
    if (farthestKey !== null) {
      URL.revokeObjectURL(pageUrlCache.get(farthestKey));
      pageUrlCache.delete(farthestKey);
    }
  }
  return url;
}

async function showComicPage(index) {
  if (index < 0 || index >= comicPages.length) return;
  currentPageIndex = index;
  const imgEl = document.getElementById('comic-img');
  const url = await getComicPageUrl(index);
  if (url && imgEl) imgEl.src = url;

  updatePageIndicator();
  if (currentBook) {
    currentBook.currentPage = index;
    saveLibraryMeta();
  }

  if (index + 1 < comicPages.length) getComicPageUrl(index + 1);
  if (index - 1 >= 0) getComicPageUrl(index - 1);
}

function clearComicRamCache() {
  for (const url of pageUrlCache.values()) {
    URL.revokeObjectURL(url);
  }
  pageUrlCache.clear();
  currentZip = null;
  comicPages = [];
}

function nextPage() {
  if (!currentBook) return;
  if (currentBook.type === 'cbz') {
    if (currentPageIndex < comicPages.length - 1) showComicPage(currentPageIndex + 1);
  } else if (epubRendition) {
    epubRendition.next();
  }
}

function prevPage() {
  if (!currentBook) return;
  if (currentBook.type === 'cbz') {
    if (currentPageIndex > 0) showComicPage(currentPageIndex - 1);
  } else if (epubRendition) {
    epubRendition.prev();
  }
}

function closeReader() {
  clearComicRamCache();
  if (epubBook) {
    epubBook.destroy();
    epubBook = null;
    epubRendition = null;
  }
  currentBook = null;
  document.getElementById('reader').style.display = 'none';
  document.getElementById('library-view')?.style.setProperty('display', 'block');
  renderLibrary();
}

function toggleReaderUI() {
  const hud = document.getElementById('reader-hud');
  if (!hud) return;
  hud.style.display = hud.style.display === 'none' ? 'flex' : 'none';
}

function changeFontSize(delta) {
  if (!epubRendition) return;
  epubFontSize = Math.max(70, Math.min(180, epubFontSize + delta));
  epubRendition.themes.fontSize(epubFontSize + '%');
}

function cycleEpubTheme() {
  if (!epubRendition) return;
  currentThemeIndex = (currentThemeIndex + 1) % epubThemes.length;
  const theme = epubThemes[currentThemeIndex];
  epubRendition.themes.override('background', theme.bg);
  epubRendition.themes.override('color', theme.color);
}

function toggleToc() {
  const drawer = document.getElementById('toc-drawer');
  if (drawer) drawer.classList.toggle('open');
}

function updatePageIndicator() {
  const indicator = document.getElementById('page-indicator');
  if (indicator && currentBook && currentBook.type === 'cbz') {
    indicator.textContent = `${currentPageIndex + 1}/${comicPages.length}`;
  }
}

function showLoading(visible, text = 'Đang xử lý...') {
  let loader = document.getElementById('app-loader');
  if (!loader) {
    loader = document.createElement('div');
    loader.id = 'app-loader';
    loader.style.cssText =
      'position:fixed;inset:0;background:rgba(0,0,0,0.75);color:#fff;display:none;align-items:center;justify-content:center;z-index:9999;font-size:15px;padding:20px;text-align:center;';
    document.body.appendChild(loader);
  }
  loader.textContent = text;
  loader.style.display = visible ? 'flex' : 'none';
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}