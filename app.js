// Kích hoạt lưu trữ bền vững nếu trình duyệt hỗ trợ (bỏ qua an toàn trên iOS 15)
if (navigator.storage && navigator.storage.persist) {
  navigator.storage.persist().catch(() => {});
}

localforage.config({ name: 'MyOfflineReaderDB', storeName: 'books' });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

let activeTab = 'reading'; // 'reading' | 'library' | 'series' | 'unread'
let selectedSeriesKey = null;
let currentFilter = 'all';
let searchQuery = '';
let activeBook = null;
let uiVisible = true;
let hudTimer = null;

// Biến Long-press (nhấn giữ bìa)
let pressTimer = null;
let isLongPress = false;

// Biến Comic (Sliding Window Cache tối đa 6 trang chống tràn RAM 3GB)
const MAX_COMIC_CACHE = 6;
let comicZip = null;
let comicFileNames = [];
let comicCache = new Map();
let comicIndex = 0;
let isVerticalMode = false;
let verticalObserver = null;

// Biến EPUB
let epubBook = null;
let epubRendition = null;
let fontSize = 100;
const epubThemes = [
  { name: 'Sepia', bg: '#f4ecd8', color: '#3b3228' },
  { name: 'Dark', bg: '#121212', color: '#d1d1d6' },
  { name: 'Light', bg: '#ffffff', color: '#111111' }
];
let themeIdx = 0;

// --- THUẬT TOÁN TỰ ĐỘNG NHẬN DIỆN TÊN BỘ TRUYỆN (SERIES) ---
function detectSeriesName(rawTitle) {
  let name = rawTitle
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/(?:^|[\s\-_:])(?:#|vol(?:ume)?\.?|tập|tap|ch(?:apter)?\.?|issue|part|book|quyển|quyen)\s*\d+(?:\.\d+)?\b/gi, ' ')
    .replace(/[\s\-_:]+0*\d+(?:\.\d+)?\s*$/g, '')
    .replace(/[\s\-_:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return name || rawTitle.trim();
}

// --- ĐIỀU HƯỚNG BOTTOM TAB BAR & TÌM KIẾM ---
const tabTitles = {
  reading: 'Đang đọc',
  library: 'Thư viện',
  series: 'Bộ truyện',
  unread: 'Chưa đọc'
};

function switchTab(tab) {
  activeTab = tab;
  if (tab !== 'series') {
    selectedSeriesKey = null;
  }

  updateHeaderUI();

  document.getElementById('tab-reading').classList.toggle('active', tab === 'reading');
  document.getElementById('tab-library').classList.toggle('active', tab === 'library');
  document.getElementById('tab-series').classList.toggle('active', tab === 'series');
  document.getElementById('tab-unread').classList.toggle('active', tab === 'unread');

  const showFilters = (tab === 'library' || tab === 'unread' || (tab === 'series' && !selectedSeriesKey));
  document.getElementById('library-filters').style.display = showFilters ? 'flex' : 'none';

  document.getElementById('view-reading').style.display = tab === 'reading' ? 'block' : 'none';
  document.getElementById('view-library').style.display = tab === 'library' ? 'block' : 'none';
  document.getElementById('view-series').style.display = tab === 'series' ? 'block' : 'none';
  document.getElementById('view-unread').style.display = tab === 'unread' ? 'block' : 'none';

  renderAll();
}

function updateHeaderUI() {
  const backBtn = document.getElementById('btn-back-series');
  const heading = document.getElementById('page-heading');

  if (activeTab === 'series' && selectedSeriesKey) {
    backBtn.style.display = 'flex';
    heading.innerText = selectedSeriesKey;
    document.getElementById('library-filters').style.display = 'none';
  } else {
    backBtn.style.display = 'none';
    heading.innerText = tabTitles[activeTab];
    const showFilters = (activeTab === 'library' || activeTab === 'unread' || activeTab === 'series');
    document.getElementById('library-filters').style.display = showFilters ? 'flex' : 'none';
  }
}

function openSeriesDetail(seriesName) {
  selectedSeriesKey = seriesName;
  updateHeaderUI();
  renderAll();
}

function exitSeriesDetail() {
  selectedSeriesKey = null;
  updateHeaderUI();
  renderAll();
}

const searchInput = document.getElementById('search-input');
const clearBtn = document.getElementById('clear-search');

searchInput.addEventListener('input', (e) => {
  searchQuery = e.target.value.trim().toLowerCase();
  clearBtn.style.display = searchQuery ? 'flex' : 'none';
  renderAll();
});

function clearSearch() {
  searchInput.value = '';
  searchQuery = '';
  clearBtn.style.display = 'none';
  renderAll();
}

document.querySelectorAll('.chip').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentFilter = btn.dataset.filter;
    renderAll();
  });
});

// --- NHẬP FILE TỪ ỨNG DỤNG TỆP (TƯƠNG THÍCH IOS 15.8.8) ---
document.getElementById('file-input').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files);
  if (!files.length) return;

  showLoading(true);
  let importedCount = 0;

  for (const file of files) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (!['cbz', 'zip', 'epub'].includes(ext)) {
      continue;
    }

    const id = 'book_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const title = file.name.replace(/\.(cbz|zip|epub)$/i, '');

    try {
      if (ext === 'cbz' || ext === 'zip') {
        const info = await extractCbzMeta(file);
        await localforage.setItem(id, {
          id,
          title,
          type: 'cbz',
          blob: file,
          cover: info.cover,
          progress: 0,
          total: info.total,
          completed: false,
          lastRead: 0,
          addedAt: Date.now()
        });
        importedCount++;
      } else if (ext === 'epub') {
        const meta = await extractEpubMeta(file);
        await localforage.setItem(id, {
          id,
          title: meta.title || title,
          author: meta.author || '',
          type: 'epub',
          blob: file,
          cover: meta.cover,
          cfi: null,
          currentPage: 1,
          totalPages: 0,
          completed: false,
          lastRead: 0,
          addedAt: Date.now()
        });
        importedCount++;
      }
    } catch (err) {
      alert('Lỗi đọc file ' + file.name + ': ' + err.message);
    }
  }

  e.target.value = '';
  showLoading(false);
  if (importedCount > 0) {
    switchTab('library');
  } else {
    alert('Vui lòng chọn file có định dạng .cbz, .zip hoặc .epub.');
  }
});

// Nén ảnh bìa nhẹ lại (tối đa 320px) để tiết kiệm RAM khi hiển thị lưới sách trên iPhone 7 Plus
function createThumbnailBase64(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const maxW = 320;
      const scale = Math.min(1, maxW / img.width);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve('');
    };
    img.src = url;
  });
}

async function extractCbzMeta(file) {
  const zip = await JSZip.loadAsync(file);
  const imageFiles = Object.keys(zip.files)
    .filter(name => !zip.files[name].dir && /\.(jpe?g|png|webp)$/i.test(name) && !name.startsWith('__MACOSX'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  if (!imageFiles.length) return { cover: '', total: 0 };
  const blob = await zip.files[imageFiles[0]].async('blob');
  return { cover: await createThumbnailBase64(blob), total: imageFiles.length };
}

async function extractEpubMeta(file) {
  const arrayBuffer = await file.arrayBuffer();
  const book = ePub(arrayBuffer);
  const metadata = await book.loaded.metadata;
  let cover = '';
  try {
    const coverUrl = await book.coverUrl();
    if (coverUrl) {
      const res = await fetch(coverUrl);
      const blob = await res.blob();
      cover = await createThumbnailBase64(blob);
    }
  } catch (_) {}
  return { title: metadata.title, author: metadata.creator, cover };
}

// --- PHÂN LOẠI TRẠNG THÁI ---
function isBookCompleted(item) {
  if (item.completed) return true;
  if (item.type === 'cbz' && item.total > 0 && (item.progress + 1) >= item.total) return true;
  if (item.type === 'epub' && item.totalPages > 0 && item.currentPage >= item.totalPages) return true;
  return false;
}

function isBookUnread(item) {
  return !item.lastRead && !item.completed;
}

// --- HIỂN THỊ DỮ LIỆU ---
async function getAllBooks() {
  const items = [];
  await localforage.iterate((value) => {
    const matchSearch = !searchQuery ||
      value.title.toLowerCase().includes(searchQuery) ||
      (value.author && value.author.toLowerCase().includes(searchQuery));
    if (matchSearch) items.push(value);
  });
  return items;
}

function buildSeriesGroups(allItems) {
  const map = new Map();
  for (const item of allItems) {
    const seriesName = detectSeriesName(item.title);
    const key = seriesName.toLowerCase();
    if (!map.has(key)) {
      map.set(key, {
        key,
        name: seriesName,
        type: item.type,
        items: []
      });
    }
    map.get(key).items.push(item);
  }

  const groups = Array.from(map.values()).map(group => {
    group.items.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
    const firstWithCover = group.items.find(i => i.cover);
    group.cover = firstWithCover ? firstWithCover.cover : '';
    return group;
  });

  return groups.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function updateBadge(id, count) {
  const el = document.getElementById(id);
  if (count > 0) {
    el.innerText = count > 99 ? '99+' : count;
    el.style.display = 'flex';
  } else {
    el.style.display = 'none';
  }
}

async function renderAll() {
  const all = await getAllBooks();

  const readingItems = all.filter(b => !isBookUnread(b) && !isBookCompleted(b));
  const libraryItems = all;
  const unreadItems = all.filter(b => isBookUnread(b));
  const seriesGroups = buildSeriesGroups(all);

  updateBadge('badge-reading', readingItems.length);
  updateBadge('badge-library', libraryItems.length);
  updateBadge('badge-series', seriesGroups.length);
  updateBadge('badge-unread', unreadItems.length);

  renderReading(readingItems);
  renderLibrary(libraryItems);
  renderSeries(seriesGroups);
  renderUnread(unreadItems);
}

function attachCardInteractions(container, context) {
  container.querySelectorAll('.book-card[data-id]').forEach(card => {
    const id = card.dataset.id;

    const startPress = () => {
      isLongPress = false;
      card.classList.add('pressing');
      pressTimer = setTimeout(() => {
        isLongPress = true;
        card.classList.remove('pressing');
        openActionSheet(id, context);
      }, 480);
    };

    const cancelPress = () => {
      clearTimeout(pressTimer);
      card.classList.remove('pressing');
    };

    card.addEventListener('touchstart', startPress, { passive: true });
    card.addEventListener('touchend', cancelPress);
    card.addEventListener('touchmove', cancelPress, { passive: true });
    card.addEventListener('touchcancel', cancelPress);
    card.addEventListener('mousedown', startPress);
    card.addEventListener('mouseup', cancelPress);
    card.addEventListener('mouseleave', cancelPress);
    card.addEventListener('contextmenu', (e) => e.preventDefault());

    card.addEventListener('click', () => {
      if (!isLongPress) openBook(id);
    });
  });
}

function renderReading(readingItems) {
  const container = document.getElementById('reading-grid');
  const sorted = [...readingItems].sort((a, b) => b.lastRead - a.lastRead);

  if (!sorted.length) {
    container.innerHTML = `<div class="empty-state">Không có cuốn nào đang đọc dở.<br>Vào <b>Thư viện</b> hoặc <b>Bộ truyện</b> để mở truyện mới.</div>`;
    return;
  }

  container.innerHTML = sorted.map(item => {
    let progressText = '';
    if (item.type === 'cbz') {
      progressText = `Trang ${item.progress + 1} / ${item.total || '?'}`;
    } else {
      progressText = (item.currentPage && item.totalPages)
        ? `Trang ${item.currentPage} / ${item.totalPages}`
        : 'Đang đọc dở';
    }

    return `
      <div class="book-card" data-id="${item.id}">
        <div class="cover-wrap">
          ${item.cover ? `<img src="${item.cover}" alt="">` : `<div class="cover-placeholder">${item.title}</div>`}
        </div>
        <div class="book-title">${item.title}</div>
        <div class="book-progress-sub">${progressText}</div>
      </div>
    `;
  }).join('');

  attachCardInteractions(container, 'reading');
}

function renderLibrary(libraryItems) {
  const container = document.getElementById('library-grid');
  const filtered = libraryItems
    .filter(b => currentFilter === 'all' || b.type === currentFilter)
    .sort((a, b) => (b.addedAt || b.lastRead || 0) - (a.addedAt || a.lastRead || 0));

  if (!filtered.length) {
    container.innerHTML = `<div class="empty-state">Thư viện chưa có sách hoặc truyện nào.<br>Bấm <b>+ Thêm từ Tệp</b> để nhập file .cbz hoặc .epub.</div>`;
    return;
  }

  container.innerHTML = filtered.map(item => `
    <div class="book-card" data-id="${item.id}">
      <div class="cover-wrap">
        ${item.cover ? `<img src="${item.cover}" alt="">` : `<div class="cover-placeholder">${item.title}</div>`}
      </div>
      <div class="book-title">${item.title}</div>
    </div>
  `).join('');

  attachCardInteractions(container, 'library');
}

function renderSeries(seriesGroups) {
  const container = document.getElementById('series-grid');

  if (selectedSeriesKey) {
    const activeGroup = seriesGroups.find(g => g.name === selectedSeriesKey);
    if (!activeGroup) {
      selectedSeriesKey = null;
      updateHeaderUI();
    } else {
      container.innerHTML = activeGroup.items.map(item => {
        let subText = '';
        if (!isBookUnread(item) && !isBookCompleted(item)) {
          subText = item.type === 'cbz'
            ? `Đang đọc: ${item.progress + 1}/${item.total || '?'}`
            : `Trang ${item.currentPage || 1}/${item.totalPages || '?'}`;
        }

        return `
          <div class="book-card" data-id="${item.id}">
            <div class="cover-wrap">
              ${item.cover ? `<img src="${item.cover}" alt="">` : `<div class="cover-placeholder">${item.title}</div>`}
            </div>
            <div class="book-title">${item.title}</div>
            ${subText ? `<div class="book-progress-sub">${subText}</div>` : ''}
          </div>
        `;
      }).join('');

      attachCardInteractions(container, 'series');
      return;
    }
  }

  const filtered = seriesGroups.filter(g => currentFilter === 'all' || g.type === currentFilter);

  if (!filtered.length) {
    container.innerHTML = `<div class="empty-state">Chưa có bộ truyện nào.<br>Khi thêm nhiều tập cùng tên (ví dụ: <i>X-Men #41, #42</i>), app sẽ tự động gom vào đây.</div>`;
    return;
  }

  container.innerHTML = filtered.map(group => `
    <div class="book-card series-card" data-series="${group.name.replace(/"/g, '&quot;')}">
      <div class="cover-wrap">
        ${group.cover ? `<img src="${group.cover}" alt="">` : `<div class="cover-placeholder">${group.name}</div>`}
      </div>
      <div class="book-title">${group.name}</div>
      <div class="book-progress-sub">${group.items.length} tập</div>
    </div>
  `).join('');

  container.querySelectorAll('.series-card').forEach(card => {
    card.addEventListener('click', () => {
      openSeriesDetail(card.dataset.series);
    });
  });
}

function renderUnread(unreadItems) {
  const container = document.getElementById('unread-grid');
  const filtered = unreadItems
    .filter(b => currentFilter === 'all' || b.type === currentFilter)
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));

  if (!filtered.length) {
    container.innerHTML = `<div class="empty-state">Không còn cuốn nào chưa đọc.<br>Bấm <b>+ Thêm từ Tệp</b> để nạp thêm truyện hoặc sách mới.</div>`;
    return;
  }

  container.innerHTML = filtered.map(item => `
    <div class="book-card" data-id="${item.id}">
      <div class="cover-wrap">
        ${item.cover ? `<img src="${item.cover}" alt="">` : `<div class="cover-placeholder">${item.title}</div>`}
      </div>
      <div class="book-title">${item.title}</div>
    </div>
  `).join('');

  attachCardInteractions(container, 'unread');
}

// --- IOS ACTION SHEET (NHẤN GIỮ BÌA) ---
async function openActionSheet(id, context) {
  const book = await localforage.getItem(id);
  if (!book) return;

  const done = isBookCompleted(book);
  const unread = isBookUnread(book);
  document.getElementById('sheet-title').innerText = book.title;
  document.getElementById('sheet-toggle-done-btn').innerText = done ? 'Đánh dấu chưa đọc xong' : 'Đánh dấu đã đọc xong';

  const unpinBtn = document.getElementById('sheet-unpin-btn');
  unpinBtn.style.display = !unread ? 'block' : 'none';
  unpinBtn.onclick = async () => {
    book.lastRead = 0;
    book.completed = false;
    book.progress = 0;
    book.cfi = null;
    book.currentPage = 1;
    await localforage.setItem(id, book);
    closeActionSheet();
    renderAll();
  };

  document.getElementById('sheet-open-btn').onclick = () => {
    closeActionSheet();
    openBook(id);
  };

  document.getElementById('sheet-toggle-done-btn').onclick = async () => {
    book.completed = !done;
    if (book.completed && !book.lastRead) {
      book.lastRead = Date.now();
    }
    if (!book.completed && book.type === 'cbz' && (book.progress + 1) >= book.total) {
      book.progress = 0;
    }
    await localforage.setItem(id, book);
    closeActionSheet();
    renderAll();
  };

  document.getElementById('sheet-delete-btn').onclick = async () => {
    await localforage.removeItem(id);
    closeActionSheet();
    renderAll();
  };

  document.getElementById('sheet-backdrop').classList.add('open');
  document.getElementById('action-sheet').classList.add('open');
}

function closeActionSheet() {
  document.getElementById('sheet-backdrop').classList.remove('open');
  document.getElementById('action-sheet').classList.remove('open');
}

// --- TRÌNH ĐỌC & TỰ ĐỘNG ẨN THANH CÔNG CỤ ---
function toggleReaderUI(forceState, autoHideDelay = 0) {
  clearTimeout(hudTimer);
  uiVisible = typeof forceState === 'boolean' ? forceState : !uiVisible;
  document.getElementById('reader-hud').classList.toggle('hidden', !uiVisible);

  if (uiVisible && autoHideDelay > 0) {
    hudTimer = setTimeout(() => {
      uiVisible = false;
      document.getElementById('reader-hud').classList.add('hidden');
    }, autoHideDelay);
  }
}

async function openBook(id) {
  showLoading(true);
  activeBook = await localforage.getItem(id);
  activeBook.lastRead = Date.now();
  await localforage.setItem(id, activeBook);

  const readerEl = document.getElementById('reader');
  readerEl.classList.add('open');
  toggleReaderUI(true, 1600);

  if (activeBook.type === 'cbz') {
    await openComic(activeBook);
  } else {
    await openEpub(activeBook);
  }
  showLoading(false);
}

// --- COMIC READER (TỐI ƯU SLIDING WINDOW CACHE CHO RAM 3GB) ---
function clearComicCache() {
  comicCache.forEach(url => URL.revokeObjectURL(url));
  comicCache.clear();
}

function pruneComicCache(centerIdx) {
  for (const [idx, url] of comicCache.entries()) {
    if (Math.abs(idx - centerIdx) > 2) {
      URL.revokeObjectURL(url);
      comicCache.delete(idx);
    }
  }
}

async function openComic(book) {
  document.getElementById('comic-view').style.display = 'flex';
  document.getElementById('comic-controls').style.display = 'flex';
  document.getElementById('epub-view').style.display = 'none';
  document.getElementById('epub-controls').style.display = 'none';

  comicZip = await JSZip.loadAsync(book.blob);
  comicFileNames = Object.keys(comicZip.files)
    .filter(n => !comicZip.files[n].dir && /\.(jpe?g|png|webp)$/i.test(n) && !n.startsWith('__MACOSX'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  clearComicCache();
  comicIndex = Math.min(book.progress || 0, Math.max(0, comicFileNames.length - 1));
  book.total = comicFileNames.length;
  await localforage.setItem(book.id, book);

  await renderComicPage();
}

async function getComicPageUrl(idx) {
  if (comicCache.has(idx)) return comicCache.get(idx);
  const blob = await comicZip.files[comicFileNames[idx]].async('blob');
  const url = URL.createObjectURL(blob);
  comicCache.set(idx, url);

  // Giới hạn tối đa MAX_COMIC_CACHE ảnh trong RAM
  if (comicCache.size > MAX_COMIC_CACHE) {
    const oldestKey = comicCache.keys().next().value;
    if (oldestKey !== idx) {
      URL.revokeObjectURL(comicCache.get(oldestKey));
      comicCache.delete(oldestKey);
    }
  }
  return url;
}

async function renderComicPage() {
  const view = document.getElementById('comic-view');
  const total = comicFileNames.length;
  if (verticalObserver) {
    verticalObserver.disconnect();
    verticalObserver = null;
  }

  document.getElementById('reader-status').innerText = `${comicIndex + 1} / ${total}`;

  if (isVerticalMode) {
    clearComicCache();
    view.className = 'vertical';
    view.innerHTML = '';

    // Tạo khung giữ chỗ nhẹ để cuộn dọc không giải nén hàng loạt ảnh gây tràn RAM iPhone 7 Plus
    for (let i = 0; i < total; i++) {
      const slot = document.createElement('div');
      slot.className = 'v-page-slot';
      slot.dataset.idx = i;
      view.appendChild(slot);
    }

    verticalObserver = new IntersectionObserver(async (entries) => {
      for (const entry of entries) {
        const slot = entry.target;
        const idx = Number(slot.dataset.idx);
        if (entry.isIntersecting) {
          if (!slot.querySelector('img')) {
            const url = await getComicPageUrl(idx);
            const img = document.createElement('img');
            img.src = url;
            slot.appendChild(img);
            slot.style.minHeight = 'auto';
          }
          comicIndex = idx;
          document.getElementById('reader-status').innerText = `${comicIndex + 1} / ${total}`;
          activeBook.progress = comicIndex;
          activeBook.lastRead = Date.now();
          activeBook.completed = (total > 0 && (comicIndex + 1) >= total);
          localforage.setItem(activeBook.id, activeBook);
        } else {
          // Giải phóng ảnh đã cuộn qua xa để giữ RAM trống
          const img = slot.querySelector('img');
          if (img && Math.abs(idx - comicIndex) > 3) {
            slot.style.minHeight = slot.offsetHeight + 'px';
            slot.innerHTML = '';
            if (comicCache.has(idx)) {
              URL.revokeObjectURL(comicCache.get(idx));
              comicCache.delete(idx);
            }
          }
        }
      }
    }, { root: view, rootMargin: '600px 0px' });

    view.querySelectorAll('.v-page-slot').forEach(slot => verticalObserver.observe(slot));
    const targetSlot = view.children[comicIndex];
    if (targetSlot) targetSlot.scrollIntoView();
  } else {
    view.className = '';
    pruneComicCache(comicIndex);
    const url = await getComicPageUrl(comicIndex);
    view.innerHTML = `<img id="comic-img" src="${url}" alt="">`;

    // Chỉ nạp trước đúng 1 trang kế tiếp để tiết kiệm RAM
    if (comicIndex + 1 < total) getComicPageUrl(comicIndex + 1);
  }

  activeBook.progress = comicIndex;
  activeBook.lastRead = Date.now();
  activeBook.completed = (total > 0 && (comicIndex + 1) >= total);
  localforage.setItem(activeBook.id, activeBook);
}

function toggleComicMode() {
  isVerticalMode = !isVerticalMode;
  document.getElementById('btn-comic-mode').innerText = isVerticalMode ? 'Lật trang' : 'Cuộn dọc';
  document.querySelectorAll('.tap-zone').forEach(z => z.style.display = isVerticalMode ? 'none' : 'block');
  renderComicPage();
  toggleReaderUI(true, 1200);
}

// --- EPUB READER ---
async function openEpub(book) {
  document.getElementById('epub-view').style.display = 'block';
  document.getElementById('epub-controls').style.display = 'flex';
  document.getElementById('comic-view').style.display = 'none';
  document.getElementById('comic-controls').style.display = 'none';

  const area = document.getElementById('epub-area');
  area.innerHTML = '';

  const arrayBuffer = await book.blob.arrayBuffer();
  epubBook = ePub(arrayBuffer);
  epubRendition = epubBook.renderTo('epub-area', {
    width: '100%',
    height: '100%',
    flow: 'paginated',
    manager: 'default'
  });

  applyEpubTheme();
  epubRendition.themes.fontSize(fontSize + '%');

  if (book.cfi) {
    await epubRendition.display(book.cfi);
  } else {
    await epubRendition.display();
  }

  document.getElementById('reader-status').innerText = (book.currentPage && book.totalPages)
    ? `${book.currentPage} / ${book.totalPages}`
    : book.title.slice(0, 14);

  epubBook.ready.then(() => epubBook.locations.generate(1200)).then(() => {
    if (epubRendition && epubRendition.currentLocation()) {
      const loc = epubRendition.currentLocation();
      const current = epubBook.locations.locationFromCfi(loc.start.cfi);
      const total = epubBook.locations.length();
      if (total > 0) {
        activeBook.currentPage = Math.max(1, current);
        activeBook.totalPages = total;
        activeBook.completed = activeBook.currentPage >= total;
        document.getElementById('reader-status').innerText = `${activeBook.currentPage} / ${activeBook.totalPages}`;
        localforage.setItem(activeBook.id, activeBook);
      }
    }
  });

  epubRendition.on('relocated', (location) => {
    activeBook.cfi = location.start.cfi;
    activeBook.lastRead = Date.now();
    if (epubBook.locations.length()) {
      const current = epubBook.locations.locationFromCfi(location.start.cfi);
      const total = epubBook.locations.length();
      activeBook.currentPage = Math.max(1, current);
      activeBook.totalPages = total;
      activeBook.completed = activeBook.currentPage >= total || location.atEnd;
      document.getElementById('reader-status').innerText = `${activeBook.currentPage} / ${activeBook.totalPages}`;
    }
    localforage.setItem(activeBook.id, activeBook);
  });

  const nav = await epubBook.loaded.navigation;
  document.getElementById('toc-list').innerHTML = nav.toc.map(ch =>
    `<div class="toc-item" onclick="goToc('${ch.href}')">${ch.label}</div>`
  ).join('');
}

function changeFontSize(delta) {
  fontSize = Math.max(70, Math.min(180, fontSize + delta));
  if (epubRendition) epubRendition.themes.fontSize(fontSize + '%');
}

function cycleEpubTheme() {
  themeIdx = (themeIdx + 1) % epubThemes.length;
  applyEpubTheme();
}

function applyEpubTheme() {
  if (!epubRendition) return;
  const t = epubThemes[themeIdx];
  document.getElementById('epub-view').style.background = t.bg;
  epubRendition.themes.default({
    body: {
      background: t.bg + ' !important',
      color: t.color + ' !important',
      'line-height': '1.65 !important',
      'font-family': 'Georgia, serif !important'
    }
  });
}

function toggleToc() {
  document.getElementById('toc-drawer').classList.toggle('open');
}

function goToc(href) {
  epubRendition.display(href);
  document.getElementById('toc-drawer').classList.remove('open');
  toggleReaderUI(false);
}

// --- HỖ TRỢ VUỐT NGANG ---
let touchStartX = 0;
let touchStartY = 0;

document.getElementById('reader').addEventListener('touchstart', (e) => {
  touchStartX = e.changedTouches[0].screenX;
  touchStartY = e.changedTouches[0].screenY;
}, { passive: true });

document.getElementById('reader').addEventListener('touchend', (e) => {
  const dx = e.changedTouches[0].screenX - touchStartX;
  const dy = e.changedTouches[0].screenY - touchStartY;
  if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) {
    if (dx < 0) nextPage();
    else prevPage();
  }
}, { passive: true });

function prevPage() {
  if (!activeBook) return;
  if (uiVisible) toggleReaderUI(false);
  if (activeBook.type === 'cbz' && !isVerticalMode && comicIndex > 0) {
    comicIndex--;
    renderComicPage();
  } else if (activeBook.type === 'epub' && epubRendition) {
    epubRendition.prev();
  }
}

function nextPage() {
  if (!activeBook) return;
  if (uiVisible) toggleReaderUI(false);
  if (activeBook.type === 'cbz' && !isVerticalMode && comicIndex < comicFileNames.length - 1) {
    comicIndex++;
    renderComicPage();
  } else if (activeBook.type === 'epub' && epubRendition) {
    epubRendition.next();
  }
}

function closeReader() {
  clearTimeout(hudTimer);
  if (verticalObserver) {
    verticalObserver.disconnect();
    verticalObserver = null;
  }
  document.getElementById('reader').classList.remove('open');
  document.getElementById('toc-drawer').classList.remove('open');
  clearComicCache();
  comicZip = null;
  if (epubBook) { epubBook.destroy(); epubBook = null; }
  activeBook = null;
  renderAll();
}

function showLoading(show) {
  document.getElementById('loading').style.display = show ? 'flex' : 'none';
}

renderAll();