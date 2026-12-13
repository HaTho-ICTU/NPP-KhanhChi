/**
 * Supabase REST client (cloud-only, schema chuẩn hoá).
 * Đọc master data + ghi đơn thẳng vào bảng invoices/invoice_details.
 * Xác thực bằng user JWT (Auth). Có đệm offline: đơn lưu tạm, tự gửi khi có mạng.
 */
const Cloud = (() => {
  const CONFIG = window.CLOUD_CONFIG || { url: '', anonKey: '' };

  async function authHeaders(extra) {
    const token = await Auth.getAccessToken();
    return {
      'apikey': CONFIG.anonKey,
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=representation',
      ...(extra || {}),
    };
  }

  async function requestWithHeaders(method, path, body, extraHeaders) {
    const url = `${CONFIG.url}/rest/v1/${path}`;
    const doFetch = async () => {
      const opts = { method, headers: await authHeaders(extraHeaders) };
      if (body) opts.body = JSON.stringify(body);
      return fetch(url, opts);
    };
    let resp = await doFetch();
    if (resp.status === 401) {
      // access token có thể vừa hết hạn → refresh rồi thử lại 1 lần
      await Auth.refresh();
      resp = await doFetch();
    }
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Supabase ${resp.status}: ${text}`);
    }
    const text = await resp.text();
    return text ? JSON.parse(text) : null;
  }

  function request(method, path, body) {
    return requestWithHeaders(method, path, body);
  }

  function nextDay(dateStr) {
    const d = new Date(`${dateStr}T00:00:00`);
    d.setDate(d.getDate() + 1);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  // === Tải master data từ cloud (các bảng chuẩn hoá) ===
  async function downloadMasterData() {
    const regions = await request('GET', 'regions?select=*&order=name') || [];
    const customers = await request('GET', 'customers?select=*&order=name') || [];
    const products = await request('GET', 'products?select=*&order=name') || [];
    const prices = await request('GET', 'product_prices?select=*') || [];

    await DB.regions.clear();
    if (regions.length) await DB.regions.importAll(regions);
    await DB.customers.importAll(customers);
    await DB.products.importAll(products, prices);
    localStorage.setItem('master_data_at', String(Date.now()));

    return { customers: customers.length, products: products.length };
  }

  // ================================================================
  // GỬI ĐƠN LÊN CLOUD
  // Mỗi đơn = 1 lệnh rpc/save_invoice chạy trọn gói trong 1 transaction
  // (ghi đầu đơn + thay toàn bộ dòng hàng): được hết hoặc không gì.
  // Bản cũ dùng 3 request rời ⇒ hỏng giữa chừng còn đơn 0 dòng hàng,
  // gửi trùng song song ⇒ dòng hàng bị nhân đôi.
  // ================================================================

  // Lỗi do mạng (fetch hỏng) ⇒ cứ để chờ gửi lại; lỗi máy chủ trả về ⇒ báo rõ.
  function isNetworkError(err) {
    return err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(err.message || '');
  }

  function buildPayload(inv) {
    return {
      p_invoice: {
        client_uuid: inv.temp_id,
        customer_id: inv.customer_id || null,
        customer_name: inv.customer_name || null,   // dùng nếu khách đã bị xoá trên máy tính
        guest_name: inv.guest_name || null,
        guest_address: inv.guest_address || null,
        created_date: inv.created_date,
        total: inv.total,
        note: inv.note || '',
        source: 'webapp',
      },
      p_details: (inv.details || []).map((d) => {
        const isProduct = (d.item_type || 'product') === 'product';
        return {
          product_id: d.product_id || null,
          quantity: d.quantity,
          price: d.price,
          subtotal: d.subtotal,
          item_type: d.item_type || 'product',
          note: d.note || '',
          // ảnh chụp tên/ĐVT: giữ được dòng hàng kể cả khi SP đã bị xoá trên máy tính
          product_name: isProduct ? (d.product_name || null) : null,
          unit: isProduct ? (d.unit || null) : null,
        };
      }),
    };
  }

  // Một đơn chỉ được gửi 1 lần tại một thời điểm: lần gọi sau xếp hàng chờ lần trước.
  const inflight = new Map();   // temp_id -> Promise<boolean>

  function uploadOrder(invoice, opts) {
    const key = typeof invoice === 'string' ? invoice : invoice.temp_id;
    const prev = inflight.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => doUpload(key, opts || {}));
    inflight.set(key, run);
    run.finally(() => {
      if (inflight.get(key) === run) inflight.delete(key);
      refreshPendingBadge();
    }).catch(() => {});
    return run;
  }

  async function doUpload(key, opts) {
    // Luôn đọc bản MỚI NHẤT trong máy (không dùng bản người gọi đưa vào — có thể đã cũ)
    const inv = await DB.invoices.get(key);
    if (!inv) return false;                                   // đã bị xoá trên máy
    if (inv.cloud_status === 'synced' && !opts.force) return true;
    if (!navigator.onLine) return false;

    const rev = inv.local_rev || 0;
    try {
      const res = await request('POST', 'rpc/save_invoice', buildPayload(inv));
      const cur = await DB.invoices.get(key);
      // Chỉ đánh "đã gửi" nếu đơn không bị sửa trong lúc đang gửi
      if (cur && (cur.local_rev || 0) === rev) {
        cur.cloud_status = 'synced';
        cur.cloud_id = res && res.id;
        delete cur.cloud_error;
        await DB.invoices.save(cur);
      }
      return true;
    } catch (err) {
      console.warn('Cloud upload failed:', err.message);
      const cur = await DB.invoices.get(key);
      if (cur) {
        cur.cloud_status = 'pending';
        cur.cloud_error = isNetworkError(err) ? '' : err.message;
        await DB.invoices.save(cur);
      }
      return false;
    }
  }

  // === Gửi tất cả đơn còn chờ — chỉ 1 lượt chạy tại một thời điểm ===
  let syncing = null;
  function syncPending() {
    if (syncing) return syncing;
    syncing = (async () => {
      const pending = await DB.invoices.getPending();
      let synced = 0;
      for (const inv of pending) {
        if (await uploadOrder(inv.temp_id)) synced++;
      }
      return synced;
    })().finally(() => { syncing = null; refreshPendingBadge(); });
    return syncing;
  }

  // === Tự chữa đơn rỗng ===
  // Đơn trên cloud có tiền mà 0 dòng hàng, trong khi máy này vẫn còn đủ dòng
  // ⇒ gửi lại đúng các đơn đó. Chỉ khi tổng tiền cloud == tổng tiền máy
  // (đơn không bị sửa ở máy tính) để không đè lên bản sửa trên máy tính.
  const REPAIR_FULL_KEY = 'repair_empty_full_v3';
  const REPAIR_AT_KEY = 'repair_empty_at';
  const REPAIR_EVERY_MS = 6 * 3600 * 1000;
  const REPAIR_RECENT_DAYS = 14;
  let repairing = null;

  function findEmptyToRepair(localOrders, cloudRows) {
    const byUuid = {};
    for (const r of cloudRows) byUuid[r.client_uuid] = r;
    return localOrders.filter((inv) => {
      const r = byUuid[inv.temp_id];
      if (!r) return false;                                    // không có trên cloud: không đụng
      const cnt = (r.invoice_details && r.invoice_details[0] && r.invoice_details[0].count) || 0;
      return cnt === 0 && Math.abs((r.total || 0) - (inv.total || 0)) < 0.5;
    });
  }

  // force: bỏ qua giãn cách 6 giờ; fullScan: soát toàn bộ đơn trong máy
  function repairEmptyOrders(force, fullScan) {
    if (repairing) return repairing;
    repairing = (async () => {
      if (!navigator.onLine) return 0;
      const last = parseInt(localStorage.getItem(REPAIR_AT_KEY) || '0', 10);
      if (!force && Date.now() - last < REPAIR_EVERY_MS) return 0;

      // Lần đầu chạy bản mới: soát TOÀN BỘ đơn trên máy; sau đó chỉ 14 ngày gần nhất.
      const full = !!fullScan || !localStorage.getItem(REPAIR_FULL_KEY);
      const cutoff = new Date(Date.now() - REPAIR_RECENT_DAYS * 86400000).toISOString().slice(0, 10);
      const local = (await DB.invoices.getAll()).filter((inv) =>
        inv.cloud_status === 'synced'
        && inv.details && inv.details.length > 0
        && (full || (inv.created_date || '') >= cutoff));

      let fixed = 0;
      for (let i = 0; i < local.length; i += 40) {
        const chunk = local.slice(i, i + 40);
        const list = chunk.map((x) => `"${x.temp_id}"`).join(',');
        const rows = await request('GET',
          `invoices?select=client_uuid,total,invoice_details(count)&client_uuid=in.(${encodeURIComponent(list)})`) || [];
        for (const inv of findEmptyToRepair(chunk, rows)) {
          if (await uploadOrder(inv.temp_id, { force: true })) fixed++;
        }
      }
      localStorage.setItem(REPAIR_AT_KEY, String(Date.now()));
      localStorage.setItem(REPAIR_FULL_KEY, '1');
      return fixed;
    })().catch((err) => {
      console.warn('Repair failed:', err.message);
      return 0;
    }).finally(() => { repairing = null; });
    return repairing;
  }

  // === Danh mục khách/sản phẩm: tự tải lại nếu bản trong máy cũ hơn 12 giờ ===
  const MASTER_AT_KEY = 'master_data_at';
  const MASTER_EVERY_MS = 12 * 3600 * 1000;

  async function refreshMasterIfStale() {
    if (!navigator.onLine) return false;
    const last = parseInt(localStorage.getItem(MASTER_AT_KEY) || '0', 10);
    if (Date.now() - last < MASTER_EVERY_MS) return false;
    await downloadMasterData();
    return true;
  }

  // === Chấm đỏ + số đơn chờ trên nút "Đồng bộ" ===
  async function refreshPendingBadge() {
    try {
      const btn = document.querySelector('.nav-btn[data-page="sync"]');
      if (!btn) return;
      const n = (await DB.invoices.getPending()).length;
      let badge = btn.querySelector('.nav-badge');
      if (n > 0) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'nav-badge';
          btn.appendChild(badge);
        }
        badge.textContent = n > 99 ? '99+' : String(n);
      } else if (badge) {
        badge.remove();
      }
    } catch (e) { /* không chặn app vì chấm đỏ */ }
  }

  // === Tự gửi lại: lúc mở app, khi có mạng lại, khi quay lại app, và mỗi 60s nếu còn đơn chờ ===
  let autoSyncStarted = false;
  function startAutoSync() {
    if (autoSyncStarted) return;
    autoSyncStarted = true;

    const kick = async (withMaintenance) => {
      if (!navigator.onLine) return;
      try {
        const count = await syncPending();
        if (count > 0) UI.toast(`Đã gửi ${count} đơn lên cloud`);
        if (withMaintenance) {
          const fixed = await repairEmptyOrders(false);
          if (fixed > 0) UI.toast(`Đã gửi bổ sung hàng cho ${fixed} đơn`);
          refreshMasterIfStale().catch(() => {});
        }
      } catch (e) { /* lần sau thử lại */ }
    };

    window.addEventListener('online', () => kick(false));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') kick(true);
    });
    setInterval(async () => {
      if ((await DB.invoices.getPending()).length > 0) kick(false);
    }, 60000);

    refreshPendingBadge();
    kick(true);
  }

  function isConfigured() {
    return CONFIG.url && CONFIG.anonKey && !CONFIG.anonKey.includes('PLACEHOLDER');
  }

  async function getPendingCount() {
    const pending = await DB.invoices.getPending();
    return pending.length;
  }

  // === Xoá đơn trên cloud (chi tiết cascade) ===
  async function deleteOrder(clientUuid) {
    if (!isConfigured() || !navigator.onLine) return false;
    try {
      await request('DELETE', `invoices?client_uuid=eq.${clientUuid}`);
      return true;
    } catch (err) {
      console.warn('Cloud delete failed:', err.message);
      return false;
    }
  }

  // === Tải lịch sử đơn từ cloud (1 query, nhúng khách + chi tiết + sản phẩm) ===
  async function downloadHistory(startDate, endDate) {
    if (!isConfigured()) throw new Error('Cloud chưa được cấu hình');
    if (!navigator.onLine) throw new Error('Cần kết nối internet để xem lịch sử');

    let path = 'invoices?select=id,client_uuid,customer_id,guest_name,guest_address,'
      + 'created_date,total,note,source,customers(name),'
      + 'invoice_details(product_id,quantity,price,subtotal,item_type,note,product_name,unit,products(name,unit))'
      + '&order=created_date.desc';
    if (startDate) path += `&created_date=gte.${startDate}`;
    if (endDate) path += `&created_date=lt.${nextDay(endDate)}`;
    path += '&limit=300';

    const rows = await request('GET', path) || [];
    return rows.map(shapeHistoryOrder);
  }

  function shapeHistoryOrder(o) {
    const custName = (o.customers && o.customers.name) || o.guest_name || 'Khách lạ';
    const details = (o.invoice_details || []).map((d) => {
      // tên hiện tại của SP; SP đã bị xoá ⇒ dùng tên lưu kèm lúc bán
      let pname = (d.products && d.products.name) || d.product_name || '';
      if (d.item_type === 'other' && d.note) {
        pname = d.note.startsWith('Khuyến mãi')
          ? `[Khuyến mãi] ${d.note.slice('Khuyến mãi'.length).trim()}`
          : `[Khác] ${d.note}`;
      }
      return {
        product_id: d.product_id, product_name: pname, quantity: d.quantity,
        price: d.price, subtotal: d.subtotal, item_type: d.item_type, note: d.note,
      };
    });
    return {
      temp_id: o.client_uuid,   // history.js dùng temp_id làm khóa
      customer_id: o.customer_id,
      customer_name: custName,
      guest_name: o.guest_name,
      created_date: o.created_date,
      total: o.total,
      note: o.note,
      source: o.source || 'webapp',
      details,
    };
  }

  return {
    downloadMasterData, uploadOrder, deleteOrder, syncPending, startAutoSync,
    isConfigured, getPendingCount, downloadHistory, repairEmptyOrders, refreshPendingBadge,
    // dùng cho test
    _findEmptyToRepair: findEmptyToRepair, _buildPayload: buildPayload,
  };
})();
