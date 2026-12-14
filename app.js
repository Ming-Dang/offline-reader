localforage.config({
  name: 'OfflineReaderDB',
  storeName: 'books_store'
});

const MAX_COMIC_CACHE = 5;
let library = [];
let activeTab = 'reading';
let activeSeriesName = null;
let libraryFilter = 'all';
let searchQuery = '';

let currentBook = null;
let currentZip = null;
let comicPages = [];
let pageUrlCache = new Map();
let currentPageIndex = 0;
let isComicVertical = false;
let verticalObserver = null;

let epubBook = null;
let epubRendition = null;
let currentThemeIndex = 0;
const epubThemes = [
  { bg: '#0f0f11', color: '#e5e5ea' },
  { bg: '#ffffff', color: '#111111' },
  { bg: '#f4ecd8', color: '#3b2e20' }
];
let epubFontSize = 100;
let sheetTargetBookId = null;
let customCoverTargetId = null;
let isOpeningBook = false;

document.addEventListener('DOMContentLoaded', async () => {
  await loadLibrary();
  setupInputsAndFilters();
  renderAllViews();
});

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && currentBook && currentBook.type === 'cbz' && !currentZip) {
    await reopenActiveComicSilent();
  }
});

async function loadLibrary() {
  const saved = await localforage.getItem('library_meta');
  library = Array.isArray(saved) ? saved : [];
}

async function saveLibraryMeta() {
  await localforage.setItem('library_meta', library);
}

function setLoading(show, text = 'Đang xử lý...') {
  const el = document.getElementById('loading');
  if (!el) return;
  el.textContent = text;
  el.style.display = show ? 'flex' : 'none';
}

function setupInputsAndFilters() {
  const fileInput = document.getElementById('file-input');
  if (fileInput) {
    fileInput.addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      await handleImportFiles(files);
      fileInput.value = '';
    });
  }

  // Xử lý khi chọn ảnh bìa tùy chỉnh cho cuốn truyện
  const coverInput = document.getElementById('cover-input');
  if (coverInput) {
    coverInput.addEventListener('change', async (e) => {
      const imgFile = e.target.files?.[0];
      if (!imgFile || !customCoverTargetId) return;
      setLoading(true, 'Đang cập nhật ảnh bìa...');
      try {
        const book = library.find((b) => b.id === customCoverTargetId);
        if (book) {
          const thumbDataUrl = await createCompressedThumbnail(imgFile, 360);
          if (thumbDataUrl) {
            book.cover = thumbDataUrl;
            await saveLibraryMeta();
            renderAllViews();
          }
        }
      } finally {
        customCoverTargetId = null;
        coverInput.value = '';
        setLoading(false);
      }
    });
  }

  const searchInput = document.getElementById('search-input');
  const clearBtn = document.getElementById('clear-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value.trim().toLowerCase();
      if (clearBtn) clearBtn.style.display = searchQuery ? 'flex' : 'none';
      renderAllViews();
    });
  }

  document.querySelectorAll('#library-filters .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#library-filters .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      libraryFilter = chip.getAttribute('data-filter') || 'all';
      renderAllViews();
    });
  });
}

window.clearSearch = function () {
  const searchInput = document.getElementById('search-input');
  const clearBtn = document.getElementById('clear-search');
  if (searchInput) searchInput.value = '';
  if (clearBtn) clearBtn.style.display = 'none';
  searchQuery = '';
  renderAllViews();
};

async function handleImportFiles(files) {
  setLoading(true, `Đang nạp ${files.length} tệp...`);
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      setLoading(true, `Đang xử lý (${i + 1}/${files.length})...`);
      await new Promise((r) => setTimeout(r, 35));
      try {
        await importSingleFile(file);
      } catch (err) {
        console.error(err);
        alert(`Lỗi tệp "${file.name}": ${err.message || 'Không hợp lệ'}`);
      }
    }
    await saveLibraryMeta();
    renderAllViews();
  } finally {
    setLoading(false);
  }
}

async function importSingleFile(file) {
  const lower = file.name.toLowerCase();
  const isEpub = lower.endsWith('.epub');
  const isComic = lower.endsWith('.cbz') || lower.endsWith('.zip');
  if (!isEpub && !isComic) throw new Error('Chỉ hỗ trợ .cbz, .zip hoặc .epub');

  const id = 'book_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  const title = file.name.replace(/\.(cbz|zip|epub)$/i, '');
  const series = extractSeriesName(title);
  let coverDataUrl = '';
  let pageNames = [];

  const fileBlob = new Blob([await file.arrayBuffer()], { type: file.type || 'application/octet-stream' });

  if (isComic) {
    const zip = await JSZip.loadAsync(fileBlob);
    pageNames = Object.keys(zip.files)
      .filter((name) => !zip.files[name].dir && /\.(jpe?g|png|webp|gif)$/i.test(name) && !name.startsWith('__MACOSX'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    if (pageNames.length === 0) throw new Error('Không tìm thấy ảnh trong tệp truyện');

    const firstBlob = await zip.files[pageNames[0]].async('blob');
    coverDataUrl = await createCompressedThumbnail(firstBlob, 320);
  } else {
    try {
      const tempBook = ePub(fileBlob);
      await tempBook.ready;
      const coverUrl = await tempBook.coverUrl();
      if (coverUrl) {
        const res = await fetch(coverUrl);
        const cBlob = await res.blob();
        coverDataUrl = await createCompressedThumbnail(cBlob, 320);
      }
      tempBook.destroy();
    } catch (e) {}
  }

  await localforage.setItem(id + '_blob', fileBlob);

  library.unshift({
    id,
    title,
    series,
    type: isEpub ? 'epub' : 'cbz',
    cover: coverDataUrl,
    currentPage: 0,
    totalPages: pageNames.length || 1,
    status: 'unread',
    addedAt: Date.now(),
    lastReadAt: 0
  });
}

function extractSeriesName(title) {
  let clean = title.replace(/\[.*?\]|\(.*?\)/g, '').trim();
  clean = clean.replace(/(?:#|vol\.?|volume|ch\.?|chapter|tập|tap|issue)?\s*\d+(?:\.\d+)?\s*$/i, '').trim();
  clean = clean.replace(/[-–—:]\s*$/, '').trim();
  return clean || title;
}

function createCompressedThumbnail(blob, maxWidth = 320) {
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
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
        URL.revokeObjectURL(url);
        resolve(dataUrl);
      } catch (e) {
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

window.switchTab = function (tab) {
  activeTab = tab;
  activeSeriesName = null;

  ['reading', 'library', 'series', 'unread'].forEach((t) => {
    const view = document.getElementById('view-' + t);
    const btn = document.getElementById('tab-' + t);
    if (view) view.style.display = t === tab ? 'block' : 'none';
    if (btn) btn.classList.toggle('active', t === tab);
  });

  const filters = document.getElementById('library-filters');
  if (filters) filters.style.display = tab === 'library' ? 'flex' : 'none';

  const backBtn = document.getElementById('btn-back-series');
  if (backBtn) backBtn.style.display = 'none';

  const titles = {
    reading: 'Đang đọc',
    library: 'Thư viện',
    series: 'Bộ truyện',
    unread: 'Chưa đọc'
  };
  const heading = document.getElementById('page-heading');
  if (heading) heading.textContent = titles[tab] || 'Thư viện';

  renderAllViews();
};

window.openSeriesDetail = function (seriesName) {
  activeSeriesName = seriesName;
  const heading = document.getElementById('page-heading');
  const backBtn = document.getElementById('btn-back-series');
  if (heading) heading.textContent = seriesName;
  if (backBtn) backBtn.style.display = 'flex';
  renderSeriesView();
};

window.exitSeriesDetail = function () {
  activeSeriesName = null;
  const heading = document.getElementById('page-heading');
  const backBtn = document.getElementById('btn-back-series');
  if (heading) heading.textContent = 'Bộ truyện';
  if (backBtn) backBtn.style.display = 'none';
  renderSeriesView();
};

function renderAllViews() {
  updateBadges();
  renderReadingView();
  renderLibraryView();
  renderSeriesView();
  renderUnreadView();
}

function updateBadges() {
  const readingCount = library.filter((b) => b.status === 'reading').length;
  const libraryCount = library.length;
  const unreadCount = library.filter((b) => b.status === 'unread').length;
  const seriesSet = new Set(library.map((b) => b.series));

  setBadge('badge-reading', readingCount);
  setBadge('badge-library', libraryCount);
  setBadge('badge-series', seriesSet.size);
  setBadge('badge-unread', unreadCount);
}

function setBadge(id, count) {
  const el = document.getElementById(id);
  if (!el) return;
  if (count > 0) {
    el.textContent = count;
    el.style.display = 'flex';
  } else {
    el.style.display = 'none';
  }
}

function filterBySearch(list) {
  if (!searchQuery) return list;
  return list.filter(
    (b) => b.title.toLowerCase().includes(searchQuery) || (b.series && b.series.toLowerCase().includes(searchQuery))
  );
}

function renderReadingView() {
  const grid = document.getElementById('reading-grid');
  if (!grid) return;
  const list = filterBySearch(library.filter((b) => b.status === 'reading')).sort(
    (a, b) => (b.lastReadAt || 0) - (a.lastReadAt || 0)
  );
  renderBookCards(grid, list, 'Chưa có truyện nào đang đọc dở.');
}

function renderLibraryView() {
  const grid = document.getElementById('library-grid');
  if (!grid) return;
  let list = filterBySearch(library);
  if (libraryFilter !== 'all') {
    list = list.filter((b) => b.type === libraryFilter);
  }
  renderBookCards(grid, list, 'Thư viện trống. Nhấn "+ Thêm từ Tệp" để nạp truyện.');
}

function renderUnreadView() {
  const grid = document.getElementById('unread-grid');
  if (!grid) return;
  const list = filterBySearch(library.filter((b) => b.status === 'unread'));
  renderBookCards(grid, list, 'Không có truyện chưa đọc.');
}

function renderSeriesView() {
  const grid = document.getElementById('series-grid');
  if (!grid) return;

  if (activeSeriesName) {
    const books = filterBySearch(library.filter((b) => b.series === activeSeriesName)).sort((a, b) =>
      a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' })
    );
    renderBookCards(grid, books, 'Không tìm thấy tập nào trong bộ này.');
    return;
  }

  const groups = new Map();
  filterBySearch(library).forEach((b) => {
    const key = b.series || b.title;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  });

  if (groups.size === 0) {
    grid.innerHTML = `<div class="empty-state">Chưa có bộ truyện nào.</div>`;
    return;
  }

  grid.innerHTML = Array.from(groups.entries())
    .map(([seriesName, books]) => {
      const sorted = [...books].sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
      const coverBook = sorted.find((b) => b.cover) || sorted[0];
      const coverHtml = coverBook?.cover
        ? `<img src="${coverBook.cover}" alt="" loading="lazy" />`
        : `<div class="cover-placeholder">${escapeHtml(seriesName)}</div>`;
      const safeSeries = seriesName.replace(/'/g, "\\'");

      return `
        <div class="book-card series-card" onclick="openSeriesDetail('${safeSeries}')">
          <div class="cover-wrap">${coverHtml}</div>
          <div class="book-title">${escapeHtml(seriesName)}</div>
          <div class="book-progress-sub">${books.length} tập</div>
        </div>
      `;
    })
    .join('');
}

function renderBookCards(container, books, emptyMsg) {
  if (!books.length) {
    container.innerHTML = `<div class="empty-state">${emptyMsg}</div>`;
    return;
  }

  container.innerHTML = books
    .map((book) => {
      const subText =
        book.status === 'done'
          ? 'Đã xong'
          : book.type === 'cbz'
          ? `${book.currentPage + 1}/${book.totalPages}`
          : 'EPUB';

      const coverHtml = book.cover
        ? `<img src="${book.cover}" alt="" loading="lazy" />`
        : `<div class="cover-placeholder">${escapeHtml(book.title)}</div>`;

      return `
        <div class="book-card" data-id="${book.id}">
          <div class="cover-wrap">${coverHtml}</div>
          <div class="book-title">${escapeHtml(book.title)}</div>
          <div class="book-progress-sub">${subText}</div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.book-card').forEach((card) => {
    const id = card.getAttribute('data-id');
    let pressTimer = null;
    let longPressed = false;

    card.addEventListener(
      'touchstart',
      () => {
        longPressed = false;
        card.classList.add('pressing');
        pressTimer = setTimeout(() => {
          longPressed = true;
          card.classList.remove('pressing');
          openActionSheet(id);
        }, 550);
      },
      { passive: true }
    );

    card.addEventListener('touchend', () => {
      clearTimeout(pressTimer);
      card.classList.remove('pressing');
    });

    card.addEventListener('touchmove', () => {
      clearTimeout(pressTimer);
      card.classList.remove('pressing');
    });

    card.addEventListener('click', (e) => {
      if (longPressed) {
        e.preventDefault();
        return;
      }
      openBook(id);
    });

    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openActionSheet(id);
    });
  });
}

// ACTION SHEET NHẤN GIỮ BÌA (CÓ TÙY CHỌN ĐỔI ẢNH BÌA)
function openActionSheet(id) {
  const book = library.find((b) => b.id === id);
  if (!book) return;
  sheetTargetBookId = id;

  document.getElementById('sheet-title').textContent = book.title;
  const unpinBtn = document.getElementById('sheet-unpin-btn');
  const doneBtn = document.getElementById('sheet-toggle-done-btn');

  if (unpinBtn) unpinBtn.style.display = book.status !== 'unread' ? 'block' : 'none';
  if (doneBtn) doneBtn.textContent = book.status === 'done' ? 'Đánh dấu đang đọc' : 'Đánh dấu đã đọc xong';

  document.getElementById('sheet-open-btn').onclick = () => {
    closeActionSheet();
    openBook(id);
  };
  document.getElementById('sheet-cover-btn').onclick = () => {
    closeActionSheet();
    customCoverTargetId = id;
    document.getElementById('cover-input').click();
  };
  unpinBtn.onclick = async () => {
    book.status = 'unread';
    book.currentPage = 0;
    await saveLibraryMeta();
    closeActionSheet();
    renderAllViews();
  };
  doneBtn.onclick = async () => {
    book.status = book.status === 'done' ? 'reading' : 'done';
    await saveLibraryMeta();
    closeActionSheet();
    renderAllViews();
  };
  document.getElementById('sheet-delete-btn').onclick = async () => {
    closeActionSheet();
    await deleteBook(id);
  };

  document.getElementById('sheet-backdrop').classList.add('open');
  document.getElementById('action-sheet').classList.add('open');
}

window.closeActionSheet = function () {
  document.getElementById('sheet-backdrop').classList.remove('open');
  document.getElementById('action-sheet').classList.remove('open');
  sheetTargetBookId = null;
};

async function deleteBook(id) {
  const book = library.find((b) => b.id === id);
  if (!book) return;
  if (!confirm(`Xóa "${book.title}" khỏi thiết bị?`)) return;

  library = library.filter((b) => b.id !== id);
  await localforage.removeItem(id + '_blob');
  await localforage.removeItem(id + '_data');
  await saveLibraryMeta();
  renderAllViews();
}

window.openBook = async function (id) {
  if (isOpeningBook) return;
  const book = library.find((b) => b.id === id);
  if (!book) return;

  isOpeningBook = true;
  setLoading(true, 'Đang mở truyện...');

  try {
    await new Promise((r) => setTimeout(r, 30));

    currentBook = book;
    clearComicRamCache();

    const rawData = (await localforage.getItem(id + '_blob')) || (await localforage.getItem(id + '_data'));
    if (!rawData) {
      alert('Không tìm thấy dữ liệu tệp trong bộ nhớ.');
      return;
    }

    const fileBlob = rawData instanceof Blob ? rawData : new Blob([rawData], { type: 'application/octet-stream' });

    if (book.status === 'unread') book.status = 'reading';
    book.lastReadAt = Date.now();
    await saveLibraryMeta();

    const readerEl = document.getElementById('reader');
    const comicView = document.getElementById('comic-view');
    const epubView = document.getElementById('epub-view');
    const comicCtrl = document.getElementById('comic-controls');
    const epubCtrl = document.getElementById('epub-controls');

    if (book.type === 'cbz') {
      comicView.style.display = isComicVertical ? 'block' : 'flex';
      epubView.style.display = 'none';
      if (comicCtrl) comicCtrl.style.display = 'flex';
      if (epubCtrl) epubCtrl.style.display = 'none';
      setTapZonesVisible(!isComicVertical);

      currentZip = await JSZip.loadAsync(fileBlob);
      comicPages = Object.keys(currentZip.files)
        .filter((name) => !currentZip.files[name].dir && /\.(jpe?g|png|webp|gif)$/i.test(name) && !name.startsWith('__MACOSX'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

      book.totalPages = comicPages.length;
      currentPageIndex = Math.min(book.currentPage || 0, comicPages.length - 1);

      readerEl.classList.add('open');
      if (isComicVertical) {
        await setupVerticalComicView();
      } else {
        await showComicPage(currentPageIndex);
      }
    } else {
      comicView.style.display = 'none';
      epubView.style.display = 'block';
      if (comicCtrl) comicCtrl.style.display = 'none';
      if (epubCtrl) epubCtrl.style.display = 'flex';
      setTapZonesVisible(true);

      const epubArea = document.getElementById('epub-area');
      epubArea.innerHTML = '';
      readerEl.classList.add('open');

      epubBook = ePub(fileBlob);
      epubRendition = epubBook.renderTo('epub-area', {
        width: '100%',
        height: '100%',
        flow: 'paginated'
      });
      await epubRendition.display(book.lastCfi || undefined);
      applyEpubTheme();
      buildEpubToc();

      epubRendition.on('relocated', (loc) => {
        book.lastCfi = loc.start.cfi;
        const pct = loc.start.percentage ? Math.round(loc.start.percentage * 100) + '%' : 'EPUB';
        document.getElementById('reader-status').textContent = pct;
        saveLibraryMeta();
      });
    }
  } catch (err) {
    console.error('Lỗi mở truyện:', err);
    alert('Không thể mở truyện: ' + (err.message || 'Lỗi bộ nhớ Safari'));
    closeReader();
  } finally {
    isOpeningBook = false;
    setLoading(false);
  }
};

async function reopenActiveComicSilent() {
  if (!currentBook || currentBook.type !== 'cbz') return;
  try {
    const rawData = (await localforage.getItem(currentBook.id + '_blob')) || (await localforage.getItem(currentBook.id + '_data'));
    if (!rawData) return;
    const fileBlob = rawData instanceof Blob ? rawData : new Blob([rawData], { type: 'application/octet-stream' });
    currentZip = await JSZip.loadAsync(fileBlob);
    comicPages = Object.keys(currentZip.files)
      .filter((name) => !currentZip.files[name].dir && /\.(jpe?g|png|webp|gif)$/i.test(name) && !name.startsWith('__MACOSX'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    if (isComicVertical) {
      await setupVerticalComicView();
    } else {
      await showComicPage(currentPageIndex);
    }
  } catch (e) {}
}

function setTapZonesVisible(visible) {
  document.querySelectorAll('.tap-zone').forEach((z) => {
    z.style.display = visible ? 'block' : 'none';
  });
}

// Chạm vào màn hình khi ở chế độ cuộn dọc để ẩn/hiện thanh HUD
window.handleComicViewTap = function (e) {
  if (!isComicVertical) return;
  if (e.target.closest('.hud-pill')) return;
  toggleReaderUI();
};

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

  document.getElementById('reader-status').textContent = `${currentPageIndex + 1} / ${comicPages.length}`;
  if (currentBook) {
    currentBook.currentPage = index;
    if (index === comicPages.length - 1) currentBook.status = 'done';
    saveLibraryMeta();
  }

  if (index + 1 < comicPages.length) getComicPageUrl(index + 1);
  if (index - 1 >= 0) getComicPageUrl(index - 1);
}

// CHẾ ĐỘ CUỘN DỌC TỐI ƯU CHO IPHONE 7 PLUS (KHÔNG NHẢY TRANG, KHÔNG TRẮNG ẢNH)
window.toggleComicMode = async function () {
  if (!currentBook || currentBook.type !== 'cbz') return;
  isComicVertical = !isComicVertical;
  const btn = document.getElementById('btn-comic-mode');
  const comicView = document.getElementById('comic-view');
  if (btn) btn.textContent = isComicVertical ? 'Lật trang' : 'Cuộn dọc';

  setTapZonesVisible(!isComicVertical);

  if (isComicVertical) {
    comicView.classList.add('vertical');
    comicView.style.display = 'block';
    await setupVerticalComicView();
  } else {
    if (verticalObserver) verticalObserver.disconnect();
    comicView.classList.remove('vertical');
    comicView.style.display = 'flex';
    comicView.innerHTML = `<img id="comic-img" src="" alt="" />`;
    await showComicPage(currentPageIndex);
  }
};

async function setupVerticalComicView() {
  const comicView = document.getElementById('comic-view');
  if (verticalObserver) verticalObserver.disconnect();

  const VERTICAL_WINDOW = 8;
  const activeLoads = new Set();

  comicView.innerHTML = comicPages
    .map((_, idx) => `<div class="v-page-slot" data-index="${idx}" style="min-height:60vh;background:#0a0a0c;"><img alt="" /></div>`)
    .join('');

  const slots = comicView.querySelectorAll('.v-page-slot');

  const loadSlotImage = async (idx) => {
    if (idx < 0 || idx >= comicPages.length || activeLoads.has(idx) || !currentZip) return;
    const slot = slots[idx];
    const img = slot?.querySelector('img');
    if (!img || img.getAttribute('src')) return;

    activeLoads.add(idx);
    try {
      const blob = await currentZip.files[comicPages[idx]].async('blob');
      const url = URL.createObjectURL(blob);
      pageUrlCache.set(idx, url);
      img.onload = () => {
        slot.style.minHeight = 'auto';
      };
      img.src = url;
    } finally {
      activeLoads.delete(idx);
    }
  };

  const unloadFarImages = (centerIdx) => {
    for (const [key, url] of pageUrlCache.entries()) {
      if (Math.abs(key - centerIdx) > VERTICAL_WINDOW) {
        const img = slots[key]?.querySelector('img');
        if (img) {
          const h = slots[key].offsetHeight;
          if (h > 100) slots[key].style.minHeight = h + 'px';
          img.removeAttribute('src');
        }
        URL.revokeObjectURL(url);
        pageUrlCache.delete(key);
      }
    }
  };

  verticalObserver = new IntersectionObserver(
    (entries) => {
      let visibleIndex = currentPageIndex;
      entries.forEach((entry) => {
        const idx = Number(entry.target.getAttribute('data-index'));
        if (entry.isIntersecting) {
          visibleIndex = idx;
          loadSlotImage(idx);
          loadSlotImage(idx + 1);
          loadSlotImage(idx - 1);
        }
      });

      if (visibleIndex !== currentPageIndex) {
        currentPageIndex = visibleIndex;
        document.getElementById('reader-status').textContent = `${currentPageIndex + 1} / ${comicPages.length}`;
        if (currentBook) {
          currentBook.currentPage = currentPageIndex;
          if (currentPageIndex === comicPages.length - 1) currentBook.status = 'done';
          saveLibraryMeta();
        }
        unloadFarImages(currentPageIndex);
      }
    },
    { root: comicView, rootMargin: '600px 0px' }
  );

  slots.forEach((slot) => verticalObserver.observe(slot));

  await loadSlotImage(currentPageIndex);
  if (slots[currentPageIndex]) {
    slots[currentPageIndex].scrollIntoView({ behavior: 'auto' });
  }
}

function clearComicRamCache() {
  if (verticalObserver) verticalObserver.disconnect();
  setTapZonesVisible(true);
  for (const url of pageUrlCache.values()) {
    URL.revokeObjectURL(url);
  }
  pageUrlCache.clear();
  currentZip = null;
  comicPages = [];
}

window.nextPage = function () {
  if (!currentBook) return;
  if (currentBook.type === 'cbz') {
    if (!isComicVertical && currentPageIndex < comicPages.length - 1) {
      showComicPage(currentPageIndex + 1);
    }
  } else if (epubRendition) {
    epubRendition.next();
  }
};

window.prevPage = function () {
  if (!currentBook) return;
  if (currentBook.type === 'cbz') {
    if (!isComicVertical && currentPageIndex > 0) {
      showComicPage(currentPageIndex - 1);
    }
  } else if (epubRendition) {
    epubRendition.prev();
  }
};

window.closeReader = function () {
  clearComicRamCache();
  if (epubBook) {
    epubBook.destroy();
    epubBook = null;
    epubRendition = null;
  }
  currentBook = null;
  isComicVertical = false;
  const comicView = document.getElementById('comic-view');
  if (comicView) {
    comicView.classList.remove('vertical');
    comicView.innerHTML = `<img id="comic-img" src="" alt="" />`;
  }
  const btn = document.getElementById('btn-comic-mode');
  if (btn) btn.textContent = 'Cuộn dọc';

  document.getElementById('reader').classList.remove('open');
  renderAllViews();
};

window.toggleReaderUI = function () {
  const hud = document.getElementById('reader-hud');
  if (hud) hud.classList.toggle('hidden');
};

window.changeFontSize = function (delta) {
  if (!epubRendition) return;
  epubFontSize = Math.max(70, Math.min(180, epubFontSize + delta));
  epubRendition.themes.fontSize(epubFontSize + '%');
};

window.cycleEpubTheme = function () {
  if (!epubRendition) return;
  currentThemeIndex = (currentThemeIndex + 1) % epubThemes.length;
  applyEpubTheme();
};

function applyEpubTheme() {
  if (!epubRendition) return;
  const t = epubThemes[currentThemeIndex];
  epubRendition.themes.override('background', t.bg);
  epubRendition.themes.override('color', t.color);
}

async function buildEpubToc() {
  const listEl = document.getElementById('toc-list');
  if (!listEl || !epubBook) return;
  const nav = await epubBook.loaded.navigation;
  listEl.innerHTML = (nav.toc || [])
    .map((item) => `<div class="toc-item" data-href="${item.href}">${escapeHtml(item.label)}</div>`)
    .join('');
  listEl.querySelectorAll('.toc-item').forEach((el) => {
    el.onclick = () => {
      epubRendition.display(el.getAttribute('data-href'));
      toggleToc();
    };
  });
}

window.toggleToc = function () {
  document.getElementById('toc-drawer')?.classList.toggle('open');
};

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}