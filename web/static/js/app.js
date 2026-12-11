/* ==========================================================================
   Farm2Bill — Main Application Controller
   
   WHAT IT IS:
     The primary Single Page Application (SPA) controller running inside the browser.
     It connects all UI actions to the Go REST API, controls the POS shopping cart,
     calculates real-time GST splits, captures hardware barcode scanner inputs,
     and enforces the Master Host vs Staff Mobile Terminal security model.

   HOW IT WORKS:
     1. Role Detection (Master Host vs Staff Mobile Terminal):
        - When accessed via localhost (127.0.0.1 or host machine), it boots in Master Mode,
          granting full access to all tabs (Billing, Stock, Production, Purchases,
          Expenses, Sales Ledger, GSTR-1, Settings).
        - When accessed from a smartphone/tablet over Wi-Fi (http://<ip>:8080), it boots
          in Staff Billing Mode, restricting the UI to the POS Billing screen only.
        - Staff cannot view expenses, delete bills, change prices, or export accounting data.
        - The shop owner can unlock Master Mode on any mobile device by entering the Master PIN.
     2. Cart Management & Live Calculations:
        - Maintains in-memory CART array.
        - Checks inventory availability before adding items.
        - Real-time tax prorating and cash rounding upon quantity or discount adjustments.
     3. Barcode Scanner Support:
        - Automatically captures rapid keystrokes from USB/Bluetooth handheld barcode scanners.
        - Performs an instant lookup on the barcode column and adds matched SKUs directly to cart.
     4. Universal Multi-Printer Routing:
        - Formats finalized invoices for 80mm thermal roll, 58mm portable slip, or A4 tax invoice.
        - Native vector PDF download button for WhatsApp / email sharing.

   DATA FLOW:
     User Action / Barcode Scan -> In-Memory Cart State -> REST API Call ->
     SQLite Database Transaction -> Hardware Print / PDF Trigger -> UI Refresh
   ========================================================================== */

// Global State
let SETTINGS = {};
let PRODUCTS = [];
let ALL_BILLS = [];
let ACTIVE_CATEGORY = 'all';
let IS_MASTER_MODE = true; // Determined dynamically below
const DEFAULT_MASTER_PIN = '1234';
let LAST_BILL = null;
let CURRENT_MOBILE_POS_VIEW = 'catalog'; // 'catalog' or 'cart'

// Multi-Bill State Management (Hold & Resume Active Carts)
const GST_STATE_CODES = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh',
  '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur',
  '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '29': 'Karnataka',
  '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh'
};

function getStateFromGSTIN(gstin) {
  if (!gstin) return null;
  const clean = gstin.trim().toUpperCase();
  if (clean.length >= 2) {
    const code = clean.slice(0, 2);
    if (GST_STATE_CODES[code]) {
      return GST_STATE_CODES[code];
    }
  }
  return null;
}

function onGstinInput(val) {
  const derived = getStateFromGSTIN(val);
  if (derived && $('custState')) {
    let matched = false;
    for (let i = 0; i < $('custState').options.length; i++) {
      if ($('custState').options[i].value === derived) {
        $('custState').selectedIndex = i;
        matched = true;
        break;
      }
    }
    if (!matched) {
      $('custState').value = 'Other';
    }
  }

  const gstBadge = $('custGstTypeBadge');
  if (gstBadge) {
    const hasGst = Boolean((val || '').trim());
    if (hasGst) {
      gstBadge.innerHTML = '🏛 Wholesaler / B2B Dealer';
      gstBadge.style.background = '#eff6ff';
      gstBadge.style.color = '#1d4ed8';
      gstBadge.style.borderColor = '#93c5fd';
    } else {
      gstBadge.innerHTML = '🛍 Retail Consumer';
      gstBadge.style.background = '#f1f5f9';
      gstBadge.style.color = '#475569';
      gstBadge.style.borderColor = '#cbd5e1';
    }
  }
}

function onStateSelectChange() {
  saveCurrentBillTabForm();
}

let BILL_TABS = [
  {
    id: 1,
    title: 'Bill 1',
    cart: [],
    customer: { name: '', phone: '', gstin: '', address: '' },
    gstOn: false,
    discount: 0,
    paid: '',
    payMode: 'Cash'
  }
];
let ACTIVE_BILL_INDEX = 0;
let CART = BILL_TABS[0].cart;

/**
 * api is a generic async fetch wrapper with JSON serialization and error handling.
 * Flow: attaches headers & admin token -> dispatches fetch -> parses JSON -> throws on HTTP error.
 */
async function api(method, endpoint, body) {
  const headers = { 'Content-Type': 'application/json' };
  const adminToken = localStorage.getItem('farm2bill_admin_token');
  if (adminToken) {
    headers['X-Admin-Token'] = adminToken;
  }

  const res = await fetch(endpoint, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP Error ${res.status}`);
  }
  return data;
}

const $ = id => document.getElementById(id);
const formatINR = n => '₹' + Number(n || 0).toLocaleString('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});
const escapeHtml = str => String(str || '').replace(/[&<>'"]/g, tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag));

/**
 * initApp bootstraps the application on page load.
 * Flow: initializes dates -> determines Master vs Staff role -> fetches settings & products ->
 *       renders product grid -> binds keyboard shortcuts -> loads dashboard if in master mode.
 */
async function initApp() {
  $('billDate').value = new Date().toISOString().slice(0, 10);
  $('puDate').value = new Date().toISOString().slice(0, 10);
  $('exDate').value = new Date().toISOString().slice(0, 10);
  $('prodBatchDate').value = new Date().toISOString().slice(0, 10);

  // Set default dates for reports (first day of month to today)
  const today = new Date().toISOString().slice(0, 10);
  const firstOfMonth = today.slice(0, 8) + '01';
  $('filterFrom').value = firstOfMonth;
  $('filterTo').value = today;
  if ($('reportMonthPicker')) {
    $('reportMonthPicker').value = today.slice(0, 7);
  }

  setupKeyboardShortcuts();

  // 1. Immediately determine and visually activate the current tab BEFORE any async network calls.
  // Rule: Fresh launch, first-time open, or reopening after closing ALWAYS opens on 'dash' (Dashboard).
  // Within the same running session, refreshing/reloading preserves the previous active page.
  const isSessionReload = (function() {
    try {
      const navEntries = performance.getEntriesByType('navigation');
      if (navEntries && navEntries.length > 0) {
        return navEntries[0].type === 'reload';
      }
      return performance.navigation && performance.navigation.type === 1;
    } catch (_) {
      return false;
    }
  })();

  let activePage = 'dash';
  if (isSessionReload) {
    try {
      activePage = sessionStorage.getItem('farm2bill_session_tab') || (window.location.hash || '').replace(/^#/, '').trim() || 'dash';
    } catch (_) {
      activePage = (window.location.hash || '').replace(/^#/, '').trim() || 'dash';
    }
  } else {
    // Fresh launch / new session: clear temporary storage and URL hash
    try {
      sessionStorage.removeItem('farm2bill_session_tab');
      localStorage.removeItem('farm2bill_active_tab');
      if (window.location.hash) {
        history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    } catch (_) {}
    activePage = 'dash';
  }

  const validTabs = ['dash', 'pos', 'inventory', 'production', 'purchases', 'expenses', 'bills', 'gstr1', 'settings'];
  if (!validTabs.includes(activePage)) {
    activePage = 'dash';
  }

  // Pre-activate tab in DOM immediately
  document.querySelectorAll('#navTabs button').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
  const preBtn = document.querySelector(`#navTabs button[data-tab="${activePage}"]`);
  const prePane = $(`tab-${activePage}`);
  if (preBtn) preBtn.classList.add('active');
  if (prePane) prePane.classList.add('active');

  try {
    SETTINGS = await api('GET', '/api/settings');
    PRODUCTS = await api('GET', '/api/products');
    await loadCategories();
    
    // Determine Master vs Staff mode with up-to-date settings & PIN
    determineRoleMode();

    // Apply and synchronize default settings to UI and billing counter
    applySettingsToUI();

    renderProductsGrid();
    renderCart();
    renderBillTabs();

    // Remote staff terminals are restricted to POS billing tab
    if (!IS_MASTER_MODE && activePage !== 'pos') {
      activePage = 'pos';
    }

    if (IS_MASTER_MODE) {
      loadDashboard();
      loadInventoryTable();
      loadProductionTable();
      loadStockMoves();
      loadPurchases();
      loadExpenses();
      loadBills();
      loadGSTR1Report();
      populateSettingsForm();
      if (SETTINGS && !SETTINGS.onboardingCompleted) {
        setTimeout(() => openOnboardingWizard(false), 300);
      } else if (!localStorage.getItem('farm2bill_tutorial_done')) {
        setTimeout(() => startAppTutorial(), 450);
      }
    }

    // Switch directly to the restored active page
    switchTab(activePage);

    if (window.innerWidth <= 850) {
      switchMobilePosView(CURRENT_MOBILE_POS_VIEW);
    }
  } catch (err) {
    console.error('Initialization error:', err);
  }
}

// --------------------------------------------------------------------------
// 1. Master System vs Client Mobile Terminal Role Detection
// --------------------------------------------------------------------------

/**
 * determineRoleMode checks if caller is on host desktop or a remote Wi-Fi device.
 * Flow: checks window.location.hostname -> if localhost or PIN verified -> Master Mode;
 *       otherwise -> Staff Mobile Billing Mode.
 */
function determineRoleMode() {
  const isLocalHost = window.location.hostname === 'localhost' || 
                      window.location.hostname === '127.0.0.1' || 
                      window.location.protocol === 'file:';
  
  const savedToken = localStorage.getItem('farm2bill_admin_token');

  // Master mode if running locally on host PC or valid unlock token verified by server
  if (isLocalHost || (savedToken && SETTINGS && SETTINGS.masterPin && savedToken === SETTINGS.masterPin)) {
    enableMasterMode();
  } else {
    // If token was present but server didn't authenticate it, clean up stale token
    if (savedToken && (!SETTINGS || !SETTINGS.masterPin)) {
      localStorage.removeItem('farm2bill_admin_token');
    }
    enableClientStaffMode();
  }
}

/**
 * enableClientStaffMode hides all non-billing tabs for mobile Wi-Fi devices.
 */
function enableClientStaffMode() {
  IS_MASTER_MODE = false;
  document.body.classList.add('client-staff-mode');

  // Hide all non-billing tabs in staff mobile mode
  const allowedTabs = ['pos'];
  document.querySelectorAll('#navTabs button').forEach(btn => {
    if (!allowedTabs.includes(btn.dataset.tab)) {
      btn.style.display = 'none';
    }
  });

  // Update header indicator
  $('statusText').textContent = 'Staff';
  $('statusPill').style.background = '#0284c7';

  // Mobile/Client terminals print to Master System
  if ($('saveAndPrintBtn')) {
    $('saveAndPrintBtn').innerHTML = '🖨️ Send to Master Printer (F10)';
  }
  if ($('printQueueBtn')) {
    $('printQueueBtn').style.display = 'none';
  }
  if ($('qrBtn')) {
    $('qrBtn').style.display = 'none';
  }

  // Add a compact unlock master button
  const tools = document.querySelector('.header-tools');
  if (!$('unlockMasterBtn')) {
    const unlockBtn = document.createElement('button');
    unlockBtn.id = 'unlockMasterBtn';
    unlockBtn.className = 'tool-btn';
    unlockBtn.innerHTML = '🔑 Master';
    unlockBtn.onclick = promptMasterPin;
    tools.prepend(unlockBtn);
  }

  switchTab('pos');
}

/**
 * enableMasterMode reveals all management tabs for the host administrator.
 */
function enableMasterMode() {
  IS_MASTER_MODE = true;
  document.body.classList.remove('client-staff-mode');
  
  document.querySelectorAll('#navTabs button').forEach(btn => {
    btn.style.display = 'inline-block';
  });

  $('statusText').textContent = 'Master System';
  $('statusPill').style.background = 'rgba(0, 0, 0, 0.2)';

  if ($('saveAndPrintBtn')) {
    $('saveAndPrintBtn').innerHTML = '🖨 Save & Print (F10)';
  }
  if ($('printQueueBtn')) {
    $('printQueueBtn').style.display = 'inline-flex';
  }

  if ($('unlockMasterBtn')) {
    $('unlockMasterBtn').remove();
  }
  if ($('qrBtn')) {
    $('qrBtn').style.display = 'inline-flex';
  }

  startMasterPrintQueuePoller();
}

/**
 * promptMasterPin prompts the user for admin PIN to upgrade to master mode.
 */
async function promptMasterPin() {
  const pin = prompt('Enter Master Admin PIN to unlock full management & reports:');
  if (!pin) return;
  const entered = pin.trim();
  if (!entered) return;
  try {
    const res = await api('POST', '/api/auth/verify', { pin: entered });
    if (res && res.ok) {
      localStorage.setItem('farm2bill_admin_token', entered);
      alert('✅ Master Access Granted.');
      location.reload();
    }
  } catch (err) {
    alert('❌ ' + (err.message || 'Invalid Master PIN. Client billing mode remains active.'));
  }
}

// --------------------------------------------------------------------------
// 2. Navigation Tabs
// --------------------------------------------------------------------------

document.querySelectorAll('#navTabs button').forEach(btn => {
  btn.onclick = () => {
    switchTab(btn.dataset.tab);
  };
});

/**
 * switchTab activates the chosen tab pane and triggers its data loader.
 */
function switchTab(tabId) {
  if (!IS_MASTER_MODE && tabId !== 'pos') {
    alert('Restricted: Management & reports are only accessible on the Master Host.');
    return;
  }

  document.querySelectorAll('#navTabs button').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));

  const targetBtn = document.querySelector(`#navTabs button[data-tab="${tabId}"]`);
  const targetPane = $(`tab-${tabId}`);

  if (targetBtn) targetBtn.classList.add('active');
  if (targetPane) targetPane.classList.add('active');

  // Update browser URL hash and sessionStorage so in-session refreshing preserves this exact page
  const cleanTab = tabId.replace(/^#/, '');
  if (window.location.hash !== '#' + cleanTab) {
    try {
      history.replaceState(null, '', '#' + cleanTab);
    } catch (_) {
      window.location.hash = '#' + cleanTab;
    }
  }
  try {
    sessionStorage.setItem('farm2bill_session_tab', cleanTab);
  } catch (_) {}

  // Trigger data refreshes on tab activation
  if (tabId === 'pos') {
    if (CART.length === 0) {
      applySettingsToUI();
    }
    setTimeout(() => $('barcodeScanInput').focus(), 100);
  } else if (tabId === 'dash') {
    loadDashboard();
  } else if (tabId === 'customers') {
    loadCustomersPage();
  } else if (tabId === 'inventory') {
    loadInventoryTable();
  } else if (tabId === 'production') {
    loadProductionTable();
    loadStockMoves();
  } else if (tabId === 'purchases') {
    loadPurchases();
  } else if (tabId === 'expenses') {
    loadExpenses();
  } else if (tabId === 'bills') {
    loadBills();
  } else if (tabId === 'gstr1') {
    loadGSTR1Report();
  } else if (tabId === 'settings') {
    populateSettingsForm();
    loadInstalledPrintersList();
    loadAutoStartupStatus();
  }
}

// Browser navigation and hashchange listener
window.addEventListener('hashchange', () => {
  const hashTab = (window.location.hash || '').replace(/^#/, '').trim();
  if (hashTab && $(`tab-${hashTab}`)) {
    switchTab(hashTab);
  }
});

// --------------------------------------------------------------------------
// 3. POS Billing & Catalog
// --------------------------------------------------------------------------

/**
 * renderProductsGrid renders interactive cards for all oil products.
 * Flow: filters by active category and search term -> formats card markup -> injects into grid container.
 */
function renderProductsGrid() {
  const container = $('productsGrid');
  const term = ($('barcodeScanInput').value || '').trim().toLowerCase();

  const filtered = PRODUCTS.filter(p => {
    const matchesCat = ACTIVE_CATEGORY === 'all' || p.category.toLowerCase() === ACTIVE_CATEGORY.toLowerCase();
    const matchesSearch = !term || 
      p.nameEn.toLowerCase().includes(term) || 
      (p.nameTa && p.nameTa.toLowerCase().includes(term)) ||
      (p.barcode && p.barcode.includes(term)) ||
      (p.hsn && p.hsn.includes(term));
    return matchesCat && matchesSearch;
  });

  if (!filtered.length) {
    container.innerHTML = `<div style="grid-column:1/-1; text-align:center; padding:40px; color:#64748b;">No products found matching criteria.</div>`;
    return;
  }

  container.innerHTML = filtered.map(p => {
    const isOut = p.stock <= 0;
    const isLow = !isOut && p.stock <= (p.lowAlert || 5);
    let badgeClass = '';
    let badgeText = `Stk: ${p.stock}`;
    if (isOut) {
      badgeClass = 'out-of-stock';
      badgeText = 'Out of Stock';
    } else if (isLow) {
      badgeClass = 'low';
      badgeText = `Low: ${p.stock}`;
    }

    return `
      <div class="product-card ${isOut ? 'card-out-of-stock' : ''}" onclick="addToCart('${p.id}')">
        <span class="prod-badge ${badgeClass}">${badgeText}</span>
        <div>
          <div class="prod-title-en">${p.nameEn}</div>
          <div class="prod-title-ta">${p.nameTa || ''}</div>
          <div class="prod-variant">${p.variant || ''}</div>
        </div>
        <div class="prod-footer">
          <div>
            <div class="prod-price">${formatINR(p.price)}</div>
            ${p.mrp > p.price ? `<div class="prod-mrp">${formatINR(p.mrp)}</div>` : ''}
          </div>
          <div class="prod-stock-tag">${p.unit}</div>
        </div>
      </div>
    `;
  }).join('');
}

// Category filter pills delegation
const categoryPillsContainer = $('categoryPills');
if (categoryPillsContainer) {
  categoryPillsContainer.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill-btn');
    if (!btn) return;
    categoryPillsContainer.querySelectorAll('.pill-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    ACTIVE_CATEGORY = btn.getAttribute('data-cat') || 'all';
    renderProductsGrid();
  });
}

// Barcode scanner & search input
$('barcodeScanInput').addEventListener('input', () => {
  const code = $('barcodeScanInput').value.trim();
  // Check exact barcode match
  const exactMatch = PRODUCTS.find(p => p.barcode && p.barcode === code);
  if (exactMatch) {
    addToCart(exactMatch.id);
    clearSearch();
    return;
  }
  renderProductsGrid();
});

$('barcodeScanInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const term = $('barcodeScanInput').value.trim();
    const match = PRODUCTS.find(p => 
      (p.barcode && p.barcode === term) || 
      p.nameEn.toLowerCase() === term.toLowerCase()
    );
    if (match) {
      addToCart(match.id);
      clearSearch();
    }
  }
});

function clearSearch() {
  $('barcodeScanInput').value = '';
  renderProductsGrid();
  $('barcodeScanInput').focus();
}

/**
 * addToCart adds an item to the active billing cart with stock availability guard.
 */
function addToCart(productId) {
  const product = PRODUCTS.find(p => p.id === productId);
  if (!product) return;

  if (product.stock <= 0) {
    alert(`⚠️ Warning: ${product.nameEn} has ZERO stock. Please add stock before billing.`);
    return;
  }

  const existing = CART.find(c => c.productId === productId);
  if (existing) {
    if (existing.qty + 1 > product.stock) {
      alert(`Cannot add more: Only ${product.stock} units available in stock.`);
      return;
    }
    existing.qty += 1;
  } else {
    CART.push({
      productId: product.id,
      nameEn: product.nameEn,
      nameTa: product.nameTa,
      category: product.category,
      hsn: product.hsn,
      barcode: product.barcode,
      price: product.price,
      mrp: product.mrp || product.price,
      gstPct: product.gstPct !== undefined ? product.gstPct : 5,
      qty: 1
    });
  }

  renderCart();
}

/**
 * updateCartQty adjusts the quantity of a cart line item by +1 or -1.
 */
function updateCartQty(index, delta) {
  if (!CART[index]) return;
  const p = PRODUCTS.find(prod => prod.id === CART[index].productId);
  const newQty = CART[index].qty + delta;

  if (newQty <= 0) {
    CART.splice(index, 1);
  } else {
    if (p && newQty > p.stock) {
      alert(`Stock limit reached: Only ${p.stock} units available.`);
      return;
    }
    CART[index].qty = newQty;
  }
  renderCart();
}

/**
 * setCartQtyDirect handles direct numerical input in the cart table.
 */
function setCartQtyDirect(index, val) {
  const q = Number(val) || 1;
  const p = PRODUCTS.find(prod => prod.id === CART[index].productId);
  if (q <= 0) {
    CART.splice(index, 1);
  } else if (p && q > p.stock) {
    alert(`Only ${p.stock} units in stock. Setting to maximum available.`);
    CART[index].qty = p.stock;
  } else {
    CART[index].qty = q;
  }
  renderCart();
}

function removeFromCart(index) {
  CART.splice(index, 1);
  renderCart();
}

function onDeliveryTypeChange() {
  saveCurrentBillTabForm();
}

function clearCart() {
  const isGstDefault = SETTINGS && SETTINGS.gstDefaultOn === true;
  if (BILL_TABS[ACTIVE_BILL_INDEX]) {
    BILL_TABS[ACTIVE_BILL_INDEX].cart = [];
    BILL_TABS[ACTIVE_BILL_INDEX].customer = { name: '', phone: '', gstin: '', address: '' };
    BILL_TABS[ACTIVE_BILL_INDEX].discount = 0;
    BILL_TABS[ACTIVE_BILL_INDEX].paid = '';
    BILL_TABS[ACTIVE_BILL_INDEX].payMode = 'Cash';
    BILL_TABS[ACTIVE_BILL_INDEX].deliveryType = 'Office';
    BILL_TABS[ACTIVE_BILL_INDEX].splitCash = '';
    BILL_TABS[ACTIVE_BILL_INDEX].splitUPI = '';
    BILL_TABS[ACTIVE_BILL_INDEX].gstOn = isGstDefault;
  }
  CART = BILL_TABS[ACTIVE_BILL_INDEX].cart;
  if ($('billDiscount')) $('billDiscount').value = 0;
  if ($('custName')) $('custName').value = '';
  if ($('custPhone')) $('custPhone').value = '';
  if ($('custGstin')) $('custGstin').value = '';
  if ($('custAddress')) $('custAddress').value = '';
  if ($('billPaid')) $('billPaid').value = '';
  if ($('billPayMode')) $('billPayMode').value = 'Cash';
  if ($('billDeliveryType')) $('billDeliveryType').value = 'Office';
  if ($('billSplitCash')) $('billSplitCash').value = '';
  if ($('billSplitUPI')) $('billSplitUPI').value = '';
  if ($('customerStatusBar')) $('customerStatusBar').style.display = 'none';
  if ($('btnViewCustHistory')) $('btnViewCustHistory').style.display = 'none';
  currentCustomerLookup = null;
  onGstinInput('');
  onPayModeChange();
  if ($('gstToggle')) {
    $('gstToggle').checked = isGstDefault;
    toggleGSTMode();
  }
  renderCart();
  renderBillTabs();
}

/**
 * Multi-Bill Active Tabs Logic (Hold & Resume Active Carts)
 */
function renderBillTabs() {
  const container = $('billTabsList');
  if (!container) return;

  container.innerHTML = BILL_TABS.map((tab, idx) => {
    const isActive = idx === ACTIVE_BILL_INDEX;
    const count = tab.cart.reduce((sum, it) => sum + (it.qty || 1), 0);
    const cust = tab.customer && tab.customer.name ? tab.customer.name : '';
    const label = cust ? `${tab.title} (${cust})` : tab.title;

    return `
      <div class="bill-tab ${isActive ? 'active' : ''}" onclick="switchBillTab(${idx})">
        <span>🧾</span>
        <span>${escapeHtml(label)}</span>
        <span class="tab-badge">${count}</span>
        ${BILL_TABS.length > 1 ? `<span class="tab-close" onclick="closeBillTab(event, ${idx})" title="Close bill">✕</span>` : ''}
      </div>
    `;
  }).join('');

  const titleElem = $('currentBillTitleDisplay');
  if (titleElem && BILL_TABS[ACTIVE_BILL_INDEX]) {
    titleElem.textContent = `${BILL_TABS[ACTIVE_BILL_INDEX].title} / நடப்பு பில்`;
  }
}

function addNewBillTab() {
  saveCurrentBillTabForm();
  const nextId = BILL_TABS.length > 0 ? Math.max(...BILL_TABS.map(b => b.id)) + 1 : 1;
  const isGstDefault = SETTINGS && SETTINGS.gstDefaultOn === true;
  const newBill = {
    id: nextId,
    title: `Bill ${nextId}`,
    cart: [],
    customer: { name: '', phone: '', gstin: '', address: '' },
    gstOn: isGstDefault,
    discount: 0,
    paid: '',
    payMode: 'Cash',
    deliveryType: 'Office'
  };
  BILL_TABS.push(newBill);
  ACTIVE_BILL_INDEX = BILL_TABS.length - 1;
  CART = BILL_TABS[ACTIVE_BILL_INDEX].cart;
  loadActiveBillTabForm();
  renderBillTabs();
  renderCart();
  if ($('custName')) $('custName').focus();
}

function switchBillTab(index) {
  if (index === ACTIVE_BILL_INDEX || !BILL_TABS[index]) return;
  saveCurrentBillTabForm();
  ACTIVE_BILL_INDEX = index;
  CART = BILL_TABS[ACTIVE_BILL_INDEX].cart;
  loadActiveBillTabForm();
  renderBillTabs();
  renderCart();
}

function closeBillTab(event, index) {
  if (event) event.stopPropagation();
  if (BILL_TABS.length <= 1) {
    if (BILL_TABS[0].cart.length > 0) {
      if (!confirm('Discard items in this bill?')) return;
    }
    clearCart();
    return;
  }
  if (BILL_TABS[index].cart.length > 0) {
    if (!confirm(`Discard ${BILL_TABS[index].title} with ${BILL_TABS[index].cart.length} items?`)) return;
  }
  BILL_TABS.splice(index, 1);
  if (ACTIVE_BILL_INDEX >= BILL_TABS.length) {
    ACTIVE_BILL_INDEX = BILL_TABS.length - 1;
  }
  CART = BILL_TABS[ACTIVE_BILL_INDEX].cart;
  loadActiveBillTabForm();
  renderBillTabs();
  renderCart();
}

function saveCurrentBillTabForm() {
  if (!BILL_TABS[ACTIVE_BILL_INDEX]) return;
  const b = BILL_TABS[ACTIVE_BILL_INDEX];
  b.customer = {
    name: $('custName') ? $('custName').value.trim() : '',
    phone: $('custPhone') ? $('custPhone').value.trim() : '',
    gstin: $('custGstin') ? $('custGstin').value.trim() : '',
    state: $('custState') ? $('custState').value : 'Tamil Nadu',
    address: $('custAddress') ? $('custAddress').value.trim() : ''
  };
  b.discount = $('billDiscount') ? Number($('billDiscount').value) || 0 : 0;
  b.paid = $('billPaid') ? $('billPaid').value : '';
  b.payMode = $('billPayMode') ? $('billPayMode').value : 'Cash';
  b.deliveryType = $('billDeliveryType') ? $('billDeliveryType').value : 'Office';
  b.splitCash = $('billSplitCash') ? $('billSplitCash').value : '';
  b.splitUPI = $('billSplitUPI') ? $('billSplitUPI').value : '';
  b.gstOn = $('gstToggle') ? $('gstToggle').checked : true;
}

function loadActiveBillTabForm() {
  if (!BILL_TABS[ACTIVE_BILL_INDEX]) return;
  const b = BILL_TABS[ACTIVE_BILL_INDEX];
  if ($('custName')) $('custName').value = b.customer.name || '';
  if ($('custPhone')) $('custPhone').value = b.customer.phone || '';
  if ($('custGstin')) $('custGstin').value = b.customer.gstin || '';
  if ($('custState')) $('custState').value = b.customer.state || 'Tamil Nadu';
  if ($('custAddress')) $('custAddress').value = b.customer.address || '';
  if ($('billDiscount')) $('billDiscount').value = b.discount || 0;
  if ($('billPaid')) $('billPaid').value = b.paid || '';
  if ($('billPayMode')) $('billPayMode').value = b.payMode || 'Cash';
  if ($('billDeliveryType')) $('billDeliveryType').value = b.deliveryType || 'Office';
  if ($('billSplitCash')) $('billSplitCash').value = b.splitCash || '';
  if ($('billSplitUPI')) $('billSplitUPI').value = b.splitUPI || '';
  onPayModeChange();
  if ($('gstToggle')) {
    const isGstDefault = SETTINGS && SETTINGS.gstDefaultOn === true;
    const tabGst = (b.gstOn !== undefined) ? b.gstOn : isGstDefault;
    $('gstToggle').checked = tabGst;
    toggleGSTMode();
  }
  const curPhone = (b.customer && b.customer.phone) || '';
  if (curPhone.length >= 5) {
    lookupCustomerLive(curPhone);
  } else {
    if ($('customerStatusBar')) $('customerStatusBar').style.display = 'none';
    if ($('btnViewCustHistory')) $('btnViewCustHistory').style.display = 'none';
  }
  onGstinInput($('custGstin') ? $('custGstin').value : '');
}

/**
 * Instant Customer Database Search & Autocomplete
 */
let customerSearchTimeout = null;
let customerLookupDebounce = null;
let currentCustomerLookup = null;
let CUSTOMER_SUGGESTIONS = [];

function onCustomerSearchInput(field) {
  const query = (field === 'phone' ? $('custPhone').value : $('custName').value).trim();

  if (field === 'phone') {
    const digits = query.replace(/\D/g, '');
    if ($('phoneValidBadge')) {
      $('phoneValidBadge').style.display = digits.length >= 10 ? 'inline-block' : 'none';
    }
    clearTimeout(customerLookupDebounce);
    customerLookupDebounce = setTimeout(() => {
      lookupCustomerLive(query);
    }, 250);
  }

  if (query.length < 1) {
    closeCustomerDropdown();
    return;
  }

  clearTimeout(customerSearchTimeout);
  customerSearchTimeout = setTimeout(async () => {
    try {
      const results = await api('GET', `/api/customers?q=${encodeURIComponent(query)}&limit=8`);
      renderCustomerDropdown(results);
    } catch (err) {
      console.error('Customer search error:', err);
    }
  }, 120);
}

function onCustomerSearchFocus(field) {
  const query = (field === 'phone' ? $('custPhone').value : $('custName').value).trim();
  if (query.length >= 1) {
    onCustomerSearchInput(field);
  }
}

function renderCustomerDropdown(customers) {
  const dropdown = $('customerDropdown');
  const list = $('customerDropdownList');
  if (!dropdown || !list) return;

  if (!customers || customers.length === 0) {
    list.innerHTML = `<div class="customer-empty-sug">⚡ New Customer (will be saved to DB automatically)</div>`;
    dropdown.style.display = 'block';
    return;
  }

  CUSTOMER_SUGGESTIONS = customers;
  list.innerHTML = customers.map((c, i) => `
    <div class="customer-suggestion-item" onclick="selectCustomerByIndex(${i})">
      <div class="cust-sug-left">
        <div class="cust-sug-name"><b>${escapeHtml(c.name)}</b></div>
        <div class="cust-sug-phone">📞 ${escapeHtml(c.phone || '-')}</div>
      </div>
      <div class="cust-sug-right">
        <span class="cust-sug-tag">${c.gstin ? 'B2B' : 'Retail'}</span>
        ${c.gstin ? `<span class="cust-sug-gst">${escapeHtml(c.gstin)}</span>` : ''}
      </div>
    </div>
  `).join('');

  dropdown.style.display = 'block';
}

function selectCustomerByIndex(index) {
  const c = CUSTOMER_SUGGESTIONS[index];
  if (!c) return;

  $('custName').value = c.name || '';
  $('custPhone').value = c.phone || '';
  if (c.gstin) {
    $('custGstin').value = c.gstin;
    onGstinInput(c.gstin);
    $('gstDetailsRow').style.display = 'flex';
  }
  if (c.state && $('custState')) {
    $('custState').value = c.state;
    $('gstDetailsRow').style.display = 'flex';
  }
  if (c.address) {
    $('custAddress').value = c.address;
    $('gstDetailsRow').style.display = 'flex';
  }

  saveCurrentBillTabForm();
  renderBillTabs();
  closeCustomerDropdown();
  lookupCustomerLive(c.phone || '');
}

async function lookupCustomerLive(phone) {
  const cleanPhone = (phone || ($('custPhone') ? $('custPhone').value : '') || '').trim();
  const statusBar = $('customerStatusBar');
  const regBadge = $('custRegStatusBadge');
  const gstBadge = $('custGstTypeBadge');
  const viewHistoryBtn = $('btnViewCustHistory');

  if (!cleanPhone || cleanPhone.length < 5) {
    if (statusBar) statusBar.style.display = 'none';
    if (viewHistoryBtn) viewHistoryBtn.style.display = 'none';
    currentCustomerLookup = null;
    return;
  }

  try {
    const res = await api('GET', `/api/customers/lookup?phone=${encodeURIComponent(cleanPhone)}`);
    currentCustomerLookup = res;

    if (statusBar) statusBar.style.display = 'flex';

    if (res && res.isRegistered) {
      if (regBadge) {
        regBadge.innerHTML = `
          <span style="color:#059669; display:inline-flex; align-items:center; gap:5px;">
            <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#10b981;"></span>
            <b>🟢 Registered Customer / பதிவுசெய்தவர்</b> (${res.totalBillsCount} visits • ${formatINR(res.totalSpent)})
          </span>
        `;
      }
      if (viewHistoryBtn) {
        viewHistoryBtn.style.display = 'inline-block';
      }

      // If customer fields are empty, auto-fill from lookup
      if (res.customer) {
        if ($('custName') && !$('custName').value && res.customer.name) {
          $('custName').value = res.customer.name;
        }
        if (res.customer.gstin && $('custGstin') && !$('custGstin').value) {
          $('custGstin').value = res.customer.gstin;
          if ($('gstDetailsRow')) $('gstDetailsRow').style.display = 'flex';
          onGstinInput(res.customer.gstin);
        }
        if (res.customer.address && $('custAddress') && !$('custAddress').value) {
          $('custAddress').value = res.customer.address;
          if ($('gstDetailsRow')) $('gstDetailsRow').style.display = 'flex';
        }
        if (res.customer.state && $('custState')) {
          $('custState').value = res.customer.state;
        }
      }
    } else {
      // First-time unregistered user
      if (regBadge) {
        regBadge.innerHTML = `
          <span style="color:#b45309; display:inline-flex; align-items:center; gap:5px;">
            <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#f59e0b;"></span>
            <b>✨ New Customer / புதிய வாடிக்கையாளர்</b> (First Visit)
          </span>
        `;
      }
      if (viewHistoryBtn) {
        viewHistoryBtn.style.display = 'none';
      }
    }

    // Refresh GST/Type Badge
    onGstinInput($('custGstin') ? $('custGstin').value : '');

  } catch (err) {
    console.error('Customer live lookup failed:', err);
  }
}

function viewCurrentCustomerHistory() {
  const phone = $('custPhone') ? $('custPhone').value.trim() : '';
  const name = $('custName') ? $('custName').value.trim() : '';
  if (!phone && !name) {
    showToast('Enter customer phone number first', 'error');
    return;
  }
  openCustomerHistory(phone || name);
}

function closeCustomerDropdown() {
  const dropdown = $('customerDropdown');
  if (dropdown) dropdown.style.display = 'none';
}

// Global click outside to dismiss customer dropdown
document.addEventListener('click', (e) => {
  const container = $('customerBoxContainer');
  if (container && !container.contains(e.target)) {
    closeCustomerDropdown();
  }
});

/**
 * toggleGSTMode switches between Tax Invoice (with GST breakdown) and Cash Bill.
 */
function toggleGSTMode() {
  const isGst = $('gstToggle') ? $('gstToggle').checked : false;
  if (BILL_TABS && BILL_TABS[ACTIVE_BILL_INDEX]) {
    BILL_TABS[ACTIVE_BILL_INDEX].gstOn = isGst;
  }
  if ($('gstToggleLabel')) {
    $('gstToggleLabel').innerHTML = isGst ? 
      '<b>GST Invoice</b> (Tax split)' : 
      '<b>Cash Bill</b> (No tax)';
  }
  if ($('gstDetailsRow')) $('gstDetailsRow').style.display = isGst ? 'flex' : 'none';
  if ($('taxBreakdownRow')) $('taxBreakdownRow').style.display = isGst ? 'flex' : 'none';
  recalcCart();
}

/**
 * renderCart updates the cart table DOM with current items.
 */
function renderCart() {
  const tbody = $('cartTableBody');
  if (!CART.length) {
    tbody.innerHTML = `<tr class="empty-cart-row"><td colspan="5">Cart is empty. Click an item or scan barcode to add.</td></tr>`;
    recalcCart();
    renderBillTabs();
    return;
  }

  tbody.innerHTML = CART.map((it, i) => `
    <tr>
      <td>
        <b>${it.nameEn}</b>
        <div style="font-size:11px; color:#64748b;">${it.nameTa || ''}</div>
      </td>
      <td>
        <div class="qty-control">
          <button class="qty-btn" onclick="updateCartQty(${i}, -1)">-</button>
          <input type="number" class="qty-input" min="1" value="${it.qty}" onchange="setCartQtyDirect(${i}, this.value)">
          <button class="qty-btn" onclick="updateCartQty(${i}, 1)">+</button>
        </div>
      </td>
      <td>${formatINR(it.price)}</td>
      <td style="font-weight:700;">${formatINR(it.qty * it.price)}</td>
      <td>
        <button class="del-btn" onclick="removeFromCart(${i})">✕</button>
      </td>
    </tr>
  `).join('');

  recalcCart();
  renderBillTabs();
  updateMobileFloatingCart();
}

/**
 * Payment Mode & Split Payment Handler
 */
function onPayModeChange() {
  const mode = $('billPayMode') ? $('billPayMode').value : 'Cash';
  const splitRow = $('splitPayRow');
  const singlePaid = $('singlePaidGroup');

  if (mode === 'Split') {
    if (splitRow) splitRow.style.display = 'flex';
    if (singlePaid) singlePaid.style.display = 'none';

    // Auto-initialize split amounts if empty
    const subtotal = CART.reduce((s, it) => s + (it.qty * it.price), 0);
    const discount = Math.max(0, Number($('billDiscount') ? $('billDiscount').value : 0) || 0);
    const grandTotal = Math.max(0, subtotal - discount);

    if ($('billSplitCash') && !$('billSplitCash').value && $('billSplitUPI') && !$('billSplitUPI').value) {
      if ($('billPaid') && $('billPaid').value) {
        $('billSplitCash').value = $('billPaid').value;
      }
    }
  } else {
    if (splitRow) splitRow.style.display = 'none';
    if (singlePaid) singlePaid.style.display = 'flex';
    if ($('billSplitCash')) $('billSplitCash').value = '';
    if ($('billSplitUPI')) $('billSplitUPI').value = '';
  }

  recalcCart();
  saveCurrentBillTabForm();
}

function onSplitPayInput(source) {
  const subtotal = CART.reduce((s, it) => s + (it.qty * it.price), 0);
  const discount = Math.max(0, Number($('billDiscount') ? $('billDiscount').value : 0) || 0);
  const grandTotal = Math.max(0, subtotal - discount);

  const cashVal = Number($('billSplitCash') ? $('billSplitCash').value : 0) || 0;

  if (source === 'cash') {
    if (grandTotal > cashVal) {
      if ($('billSplitUPI')) $('billSplitUPI').value = (grandTotal - cashVal).toFixed(0);
    } else if (cashVal >= grandTotal) {
      if ($('billSplitUPI')) $('billSplitUPI').value = '0';
    }
  }

  const updatedCash = Number($('billSplitCash') ? $('billSplitCash').value : 0) || 0;
  const updatedUPI = Number($('billSplitUPI') ? $('billSplitUPI').value : 0) || 0;
  if ($('billPaid')) {
    const totalPaid = updatedCash + updatedUPI;
    $('billPaid').value = totalPaid > 0 ? totalPaid.toFixed(0) : '';
  }

  recalcCart();
  saveCurrentBillTabForm();
}

/**
 * recalcCart computes subtotal, taxes, discount, and grand total.
 */
function recalcCart() {
  let subtotal = 0;
  let taxPortion = 0;
  const isGst = $('gstToggle').checked;

  CART.forEach(it => {
    const line = it.qty * it.price;
    subtotal += line;
    if (isGst && it.gstPct > 0) {
      taxPortion += (line * it.gstPct) / (100 + it.gstPct);
    }
  });

  const discount = Math.max(0, Number($('billDiscount').value) || 0);
  const grandTotal = Math.max(0, subtotal - discount);

  $('sumSubtotal').textContent = formatINR(subtotal);
  $('sumTaxAmt').textContent = formatINR(taxPortion);
  $('sumGrandTotal').textContent = formatINR(grandTotal);

  const isSplit = $('billPayMode') && $('billPayMode').value === 'Split';
  let paid = 0;
  let hasPaidInput = false;

  if (isSplit) {
    const c = Number($('billSplitCash') ? $('billSplitCash').value : 0) || 0;
    const u = Number($('billSplitUPI') ? $('billSplitUPI').value : 0) || 0;
    paid = c + u;
    hasPaidInput = ($('billSplitCash') && $('billSplitCash').value !== '') || ($('billSplitUPI') && $('billSplitUPI').value !== '');
    if ($('billPaid')) $('billPaid').value = paid > 0 ? paid.toFixed(0) : '';
  } else {
    hasPaidInput = !!($('billPaid') && $('billPaid').value);
    paid = hasPaidInput ? (Number($('billPaid').value) || 0) : 0;
  }

  if (!hasPaidInput) {
    $('billPaid').placeholder = grandTotal.toFixed(0);
    if ($('billChangeDisplay')) $('billChangeDisplay').style.display = 'none';
  } else if ($('billChangeDisplay')) {
    if (paid > 0) {
      const diff = paid - grandTotal;
      if (diff >= 0) {
        $('billChangeDisplay').textContent = `Change to Return: ${formatINR(diff)}`;
        $('billChangeDisplay').style.color = '#15803d';
      } else {
        $('billChangeDisplay').textContent = `Due Balance: ${formatINR(Math.abs(diff))}`;
        $('billChangeDisplay').style.color = '#b91c1c';
      }
      $('billChangeDisplay').style.display = 'block';
    } else {
      $('billChangeDisplay').style.display = 'none';
    }
  }
}

/**
 * setQuickCash populates paid amount shortcuts (Exact, +₹100, +₹500, +₹1000).
 */
function setQuickCash(val) {
  const subtotal = CART.reduce((s, it) => s + (it.qty * it.price), 0);
  const discount = Math.max(0, Number($('billDiscount') ? $('billDiscount').value : 0) || 0);
  const grandTotal = Math.max(0, subtotal - discount);
  const isSplit = $('billPayMode') && $('billPayMode').value === 'Split';

  if (isSplit) {
    if (val === 'exact') {
      if ($('billSplitCash')) $('billSplitCash').value = grandTotal > 0 ? grandTotal.toFixed(0) : '';
      if ($('billSplitUPI')) $('billSplitUPI').value = '0';
    } else if (typeof val === 'number') {
      const currentCash = Number($('billSplitCash') ? $('billSplitCash').value : 0) || 0;
      const newCash = currentCash + val;
      if ($('billSplitCash')) $('billSplitCash').value = newCash.toString();
      const remainingUPI = Math.max(0, grandTotal - newCash);
      if ($('billSplitUPI')) $('billSplitUPI').value = remainingUPI > 0 ? remainingUPI.toFixed(0) : '0';
    }
    const totalPaid = (Number($('billSplitCash') ? $('billSplitCash').value : 0) || 0) + (Number($('billSplitUPI') ? $('billSplitUPI').value : 0) || 0);
    if ($('billPaid')) $('billPaid').value = totalPaid > 0 ? totalPaid.toFixed(0) : '';
  } else {
    if (val === 'exact') {
      $('billPaid').value = grandTotal > 0 ? grandTotal.toFixed(0) : '';
    } else if (typeof val === 'number') {
      const current = Number($('billPaid').value) || 0;
      $('billPaid').value = (current + val).toString();
    }
  }
  recalcCart();
  saveCurrentBillTabForm();
}

/**
 * checkoutBill commits the invoice to backend and sends to printer / PDF.
 * Validates COMPULSORY Customer Name and Mobile Phone Number.
 */
async function checkoutBill(printFormat) {
  if (!CART.length) {
    showToast('Please add at least one item to the cart.', 'warning', 3000);
    return;
  }

  const custName = ($('custName').value || '').trim();
  const custPhone = ($('custPhone').value || '').trim();

  // Validate compulsory customer details
  if (!custName) {
    showToast('⚠️ Customer Name is COMPULSORY', 'warning', 3500);
    $('custName').focus();
    return;
  }
  if (!custPhone) {
    showToast('⚠️ Customer Mobile Phone Number is COMPULSORY', 'warning', 3500);
    $('custPhone').focus();
    return;
  }

  const isGst = $('gstToggle').checked;
  const grandTotal = Math.max(0, CART.reduce((s, it) => s + (it.qty * it.price), 0) - Number($('billDiscount').value || 0));

  const payMode = $('billPayMode') ? $('billPayMode').value : 'Cash';
  let cashPaid = 0;
  let upiPaid = 0;
  let paidVal = 0;

  if (payMode === 'Split') {
    cashPaid = Number($('billSplitCash') ? $('billSplitCash').value : 0) || 0;
    upiPaid = Number($('billSplitUPI') ? $('billSplitUPI').value : 0) || 0;
    paidVal = cashPaid + upiPaid;
    if (paidVal <= 0) {
      showToast('⚠️ Please enter Cash and/or UPI amounts for split payment', 'warning', 3500);
      if ($('billSplitCash')) $('billSplitCash').focus();
      return;
    }
  } else if (payMode === 'Cash') {
    paidVal = $('billPaid').value ? Number($('billPaid').value) : grandTotal;
    cashPaid = paidVal;
  } else if (payMode === 'UPI') {
    paidVal = $('billPaid').value ? Number($('billPaid').value) : grandTotal;
    upiPaid = paidVal;
  } else {
    paidVal = $('billPaid').value ? Number($('billPaid').value) : grandTotal;
  }

  const gstinInput = ($('custGstin') ? $('custGstin').value : '').trim().toUpperCase();
  let billCustState = ($('custState') ? $('custState').value : '').trim() || 'Tamil Nadu';
  if (gstinInput) {
    const derivedState = getStateFromGSTIN(gstinInput);
    if (derivedState) {
      billCustState = derivedState;
      if ($('custState')) $('custState').value = derivedState;
    }
  }

  const payload = {
    date: $('billDate').value || new Date().toISOString().slice(0, 10),
    customer: {
      name: custName,
      phone: custPhone,
      address: ($('custAddress').value || '').trim(),
      gstin: gstinInput,
      state: billCustState
    },
    items: CART,
    discount: Number($('billDiscount').value) || 0,
    gstOn: isGst,
    payMode: payMode,
    deliveryType: $('billDeliveryType') ? $('billDeliveryType').value : 'Office',
    paid: paidVal,
    cashPaid: cashPaid,
    upiPaid: upiPaid,
    note: ''
  };

  const activeTab = BILL_TABS[ACTIVE_BILL_INDEX];
  const isEditing = activeTab && activeTab.editingBillId;

  try {
    let bill;
    if (isEditing) {
      bill = await api('PUT', `/api/bills/${activeTab.editingBillId}`, payload);
      showToast(`✅ Bill ${bill.billNo} updated`, 'success', 3000);
    } else {
      bill = await api('POST', '/api/bills', payload);
    }
    
    // Refresh product stock cache
    PRODUCTS = await api('GET', '/api/products');
    renderProductsGrid();

    LAST_BILL = bill;

    // Print or PDF Export
    if (printFormat === 'pdf') {
      PDFEngine.saveBillPDF(bill, SETTINGS);
    } else if (IS_MASTER_MODE) {
      if (SETTINGS.printerInterface === 'browser') {
        PrintEngine.print(bill, printFormat, SETTINGS);
      } else {
        await printBillDirect(bill, printFormat);
      }
    } else {
      // Remote Mobile / Tablet Terminal Mode:
      // Send print job to Master System Print Queue!
      try {
        await api('POST', '/api/print-queue', {
          billId: bill.id,
          bill: bill,
          format: printFormat || (SETTINGS && SETTINGS.defaultPrinter) || '80mm'
        });
        showToast(`✅ Bill ${bill.billNo} Created! Queued to Master Thermal Printer.`, 'success', 5000);
      } catch (qErr) {
        console.error('Queue error:', qErr);
        showToast(`✅ Bill ${bill.billNo} created! (Master spooler note: ${qErr.message})`, 'info');
      }
    }

    // Advance Multi-Bill Tabs: close current tab if multiple bills were open, or clear it
    if (BILL_TABS.length > 1) {
      BILL_TABS.splice(ACTIVE_BILL_INDEX, 1);
      if (ACTIVE_BILL_INDEX >= BILL_TABS.length) {
        ACTIVE_BILL_INDEX = BILL_TABS.length - 1;
      }
      CART = BILL_TABS[ACTIVE_BILL_INDEX].cart;
      loadActiveBillTabForm();
      renderBillTabs();
      renderCart();
    } else {
      clearCart();
    }

    if (IS_MASTER_MODE) {
      loadDashboard();
      loadBills();
    }
  } catch (err) {
    showToast('❌ Bill Creation Failed: ' + err.message, 'danger', 4000);
  }
}

// --------------------------------------------------------------------------
// 4. Keyboard Shortcuts for High-Speed Counter Operations
// --------------------------------------------------------------------------
function setupKeyboardShortcuts() {
  window.addEventListener('keydown', (e) => {
    // Normal F5 or Ctrl+R refresh handling (especially critical for Chromium --app mode)
    if (e.key === 'F5' || (e.ctrlKey && (e.key === 'r' || e.key === 'R'))) {
      e.preventDefault();
      const currentTab = (window.location.hash || '').replace(/^#/, '').trim() || 'dash';
      try {
        sessionStorage.setItem('farm2bill_session_tab', currentTab);
      } catch (_) {}
      window.location.reload();
      return;
    }

    if (e.key === 'F2') {
      e.preventDefault();
      switchTab('pos');
      $('barcodeScanInput').focus();
    } else if (e.key === 'F3') {
      e.preventDefault();
      switchTab('pos');
      $('barcodeScanInput').focus();
      $('barcodeScanInput').select();
    } else if (e.key === 'F4') {
      e.preventDefault();
      $('gstToggle').checked = !$('gstToggle').checked;
      toggleGSTMode();
    } else if (e.key === 'F8' || (e.ctrlKey && e.key.toLowerCase() === 'n')) {
      e.preventDefault();
      switchTab('pos');
      addNewBillTab();
    } else if (e.key === 'F10') {
      e.preventDefault();
      checkoutBill('default');
    } else if (e.key === 'Escape') {
      closeCustomerDropdown();
      closeAllModals();
    }
  });

  // Preserve active tab state across in-session browser refresh button
  window.addEventListener('beforeunload', () => {
    const currentTab = (window.location.hash || '').replace(/^#/, '').trim();
    if (currentTab) {
      try {
        sessionStorage.setItem('farm2bill_session_tab', currentTab);
      } catch (_) {}
    }
  });
}

// --------------------------------------------------------------------------
// 5. Dashboard Data Loader
// --------------------------------------------------------------------------
async function loadDashboard() {
  if (!IS_MASTER_MODE) return;
  try {
    const data = await api('GET', '/api/dashboard');
    $('kpiTodaySales').textContent = formatINR(data.todaySales);
    $('kpiTodayCount').textContent = `${data.todayBillsCount} bills issued`;
    $('kpiMonthSales').textContent = formatINR(data.monthSales);
    $('kpiMonthCount').textContent = `${data.monthBillsCount} bills issued`;
    $('kpiStockValue').textContent = formatINR(data.stockValue);
    $('kpiProdCount').textContent = `${data.totalProducts} Catalog SKUs`;
    $('kpiMonthPurchases').textContent = formatINR(data.monthPurchases);
    $('kpiMonthExpenses').textContent = `Overheads: ${formatINR(data.monthExpenses)}`;

    // Low stock container
    const lowContainer = $('lowStockContainer');
    if (data.lowStockItems && data.lowStockItems.length) {
      lowContainer.innerHTML = data.lowStockItems.map(p => `
        <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid #f1f5f9;">
          <div>
            <b>${p.nameEn}</b> (${p.variant})<br>
            <small style="color:#64748b;">${p.nameTa || ''}</small>
          </div>
          <div style="text-align:right;">
            <b style="color:#ef4444; font-size:16px;">${p.stock} left</b><br>
            <small style="color:#94a3b8;">Alert at ≤ ${p.lowAlert}</small>
          </div>
        </div>
      `).join('');
    } else {
      lowContainer.innerHTML = `<div style="color:#10b981; font-weight:600; padding:15px 0;">✓ All stock levels are sufficient.</div>`;
    }

    // Recent transactions
    const bills = await api('GET', '/api/bills');
    const recent = (bills || []).slice(0, 6);
    $('recentBillsContainer').innerHTML = recent.length ? recent.map(b => `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px solid #f1f5f9;">
        <div>
          <b>${b.billNo}</b> • ${b.customer.name}<br>
          <small style="color:#64748b;">${b.date} • ${b.payMode} • ${b.items.length} items</small>
        </div>
        <div>
          <b style="font-size:15px; color:#1b5e20;">${formatINR(b.grandTotal)}</b>
        </div>
      </div>
    `).join('') : '<div style="color:#64748b; padding:10px 0;">No sales recorded yet.</div>';

    // Populate Product Category & Item Sales Summary with timeline filtering
    if ($('dashCategorySummaryBody')) {
      DASH_CATEGORY_BILLS = bills || [];
      await applyDashCategoryFilter();
    }

  } catch (err) {
    console.error('Dashboard load failed:', err);
  }
}

// --------------------------------------------------------------------------
// Category & Item Sales Summary Timeline Filtering & Renderer (Dashboard & Reports)
// --------------------------------------------------------------------------
let DASH_CATEGORY_BILLS = [];

/**
 * filterBillsByTimeline filters an array of bills based on a selected period or custom date range.
 * Uses local time components to avoid UTC date boundary issues.
 */
function filterBillsByTimeline(bills, period, customFrom, customTo) {
  if (!Array.isArray(bills) || bills.length === 0) return [];
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonthNum = now.getMonth(); // 0 = Jan, 10 = Nov

  const padZero = n => (n < 10 ? '0' + n : '' + n);
  const toDateStr = d => `${d.getFullYear()}-${padZero(d.getMonth() + 1)}-${padZero(d.getDate())}`;
  const toMonthStr = d => `${d.getFullYear()}-${padZero(d.getMonth() + 1)}`;

  const todayStr = toDateStr(now);
  const currentMonthStr = toMonthStr(now);

  const lastMonthDate = new Date(currentYear, currentMonthNum - 1, 1);
  const lastMonthStr = toMonthStr(lastMonthDate);

  const threeMonthsAgoDate = new Date(currentYear, currentMonthNum - 2, 1);
  const threeMonthsAgoMonthStr = toMonthStr(threeMonthsAgoDate);

  const dayOfWeek = now.getDay();
  const diffToMon = (dayOfWeek === 0 ? -6 : 1) - dayOfWeek;
  const monday = new Date(now);
  monday.setDate(now.getDate() + diffToMon);
  const mondayStr = toDateStr(monday);

  const fyStartYear = currentMonthNum >= 3 ? currentYear : currentYear - 1;
  const fyStartStr = `${fyStartYear}-04-01`;
  const fyEndStr = `${fyStartYear + 1}-03-31`;

  switch (period) {
    case 'today':
      return bills.filter(b => b.date === todayStr);

    case 'this_week':
      return bills.filter(b => b.date && b.date >= mondayStr && b.date <= todayStr);

    case 'this_month':
      return bills.filter(b => b.date && b.date.startsWith(currentMonthStr));

    case 'last_month':
      return bills.filter(b => b.date && b.date.startsWith(lastMonthStr));

    case 'last_3_months':
      return bills.filter(b => {
        const m = (b.date || '').slice(0, 7);
        return m >= threeMonthsAgoMonthStr && m <= currentMonthStr;
      });

    case 'fy':
      return bills.filter(b => b.date && b.date >= fyStartStr && b.date <= fyEndStr);

    case 'all':
      return bills;

    case 'custom':
      return bills.filter(b => {
        if (!b.date) return false;
        if (customFrom && b.date < customFrom) return false;
        if (customTo && b.date > customTo) return false;
        return true;
      });

    default:
      if (typeof period === 'string' && period.length === 7 && period.includes('-')) {
        return bills.filter(b => b.date && b.date.startsWith(period));
      }
      return bills;
  }
}

/**
 * renderCategoryAndItemRows formats category summary rows with exact product items sold listed under each category.
 */
function renderCategoryAndItemRows(summary, periodLabel) {
  if (!summary || !summary.categories || summary.categories.length <= 1) {
    const label = periodLabel || 'this period';
    return `
      <tr>
        <td colspan="6" class="center muted-text" style="padding:24px 16px;">
          <div style="font-size:13.5px; font-weight:600; color:#64748b;">No product sales recorded for ${escapeHtml(label)}</div>
          <div style="margin-top:10px; display:flex; justify-content:center; gap:8px; flex-wrap:wrap;">
            <button class="btn btn-sm btn-outline" onclick="selectDashCategoryPeriod('last_month')" style="font-size:11.5px; cursor:pointer;">📅 View Last Month</button>
            <button class="btn btn-sm btn-outline" onclick="selectDashCategoryPeriod('all')" style="font-size:11.5px; cursor:pointer;">📚 View All Time Data</button>
          </div>
        </td>
      </tr>
    `;
  }

  let html = '';
  summary.categories.forEach(c => {
    if (c.isTotal) {
      html += `
        <tr style="font-weight:700; background:#f1f5f9; border-top:2px solid #0f172a; font-size:13.5px;">
          <td><b>${c.icon} ${c.name}</b></td>
          <td><b>${c.qty > 0 ? c.qty.toFixed(2) : '—'}</b></td>
          <td style="color:#15803d; font-weight:700;">${formatINR(c.cash)}</td>
          <td style="color:#0284c7; font-weight:700;">${formatINR(c.bank)}</td>
          <td><b style="font-size:15px; color:#0f172a;">${formatINR(c.total)}</b></td>
          <td><span class="chip-btn" style="background:#0f172a; color:#fff; font-weight:700;">100.00%</span></td>
        </tr>
      `;
    } else {
      const itemCount = (c.items && c.items.length) || 0;
      html += `
        <tr style="background:#f8fafc; font-weight:600; border-top:1px solid #cbd5e1;">
          <td>
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-size:16px;">${c.icon}</span>
              <b style="color:#0f172a; font-size:13.5px;">${c.name}</b>
              <span style="font-size:11px; background:#e2e8f0; color:#475569; padding:1px 7px; border-radius:10px; font-weight:600;">${itemCount} ${itemCount === 1 ? 'item' : 'items'}</span>
            </div>
          </td>
          <td><b>${c.qty > 0 ? c.qty.toFixed(2) : '0'}</b></td>
          <td style="color:#15803d; font-weight:600;">${formatINR(c.cash)}</td>
          <td style="color:#0284c7; font-weight:600;">${formatINR(c.bank)}</td>
          <td><b style="font-size:14px; color:#0f172a;">${formatINR(c.total)}</b></td>
          <td><span class="chip-btn" style="background:#e0f2fe; color:#0369a1; font-weight:700;">${c.pct}%</span></td>
        </tr>
      `;
      if (c.items && c.items.length) {
        c.items.forEach(it => {
          html += `
            <tr style="background:#ffffff; border-bottom:1px dashed #e2e8f0;">
              <td style="padding-left:28px;">
                <div style="display:flex; align-items:center; gap:6px;">
                  <span style="color:#94a3b8; font-weight:bold; font-size:13px;">↳</span>
                  <b style="font-size:13px; color:#1e293b;">${escapeHtml(it.nameEn)}</b>
                  ${it.nameTa ? `<span style="font-size:11.5px; color:#64748b;">(${escapeHtml(it.nameTa)})</span>` : ''}
                  ${it.hsn ? `<span style="font-size:10px; color:#64748b; background:#f1f5f9; border:1px solid #e2e8f0; padding:1px 5px; border-radius:3px;">HSN ${escapeHtml(it.hsn)}</span>` : ''}
                </div>
              </td>
              <td style="color:#334155; font-size:12.5px;">${it.qty > 0 ? it.qty.toFixed(2) : '0'}</td>
              <td style="color:#16a34a; font-size:12.5px;">${formatINR(it.cash)}</td>
              <td style="color:#0284c7; font-size:12.5px;">${formatINR(it.bank)}</td>
              <td style="font-size:13px; font-weight:600; color:#1e293b;">${formatINR(it.total)}</td>
              <td><span class="chip-btn" style="background:#f1f5f9; color:#475569; font-size:11px; font-weight:600;">${it.pct}%</span></td>
            </tr>
          `;
        });
      }
    }
  });

  return html;
}

function onDashCategoryPeriodChange(val) {
  const customRow = $('dashCatCustomDateRow');
  if (customRow) {
    const isCustom = (val === 'custom');
    customRow.style.display = isCustom ? 'inline-flex' : 'none';
    if (isCustom) {
      const now = new Date();
      const y = now.getFullYear();
      const m = (now.getMonth() + 1 < 10 ? '0' : '') + (now.getMonth() + 1);
      const d = (now.getDate() < 10 ? '0' : '') + now.getDate();
      if ($('dashCatDateFrom') && !$('dashCatDateFrom').value) {
        $('dashCatDateFrom').value = `${y}-${m}-01`;
      }
      if ($('dashCatDateTo') && !$('dashCatDateTo').value) {
        $('dashCatDateTo').value = `${y}-${m}-${d}`;
      }
    }
  }
  applyDashCategoryFilter();
}

function selectDashCategoryPeriod(val) {
  if ($('dashCatFilterPeriod')) {
    $('dashCatFilterPeriod').value = val;
  }
  onDashCategoryPeriodChange(val);
}

async function applyDashCategoryFilter() {
  if (!$('dashCategorySummaryBody')) return;

  const periodSelect = $('dashCatFilterPeriod');
  const period = periodSelect ? periodSelect.value : 'this_month';
  const from = $('dashCatDateFrom') ? $('dashCatDateFrom').value : '';
  const to = $('dashCatDateTo') ? $('dashCatDateTo').value : '';

  // If local bills cache is not loaded yet, fetch bills from API
  if (!DASH_CATEGORY_BILLS || DASH_CATEGORY_BILLS.length === 0) {
    try {
      DASH_CATEGORY_BILLS = (await api('GET', '/api/bills')) || [];
    } catch (e) {
      console.warn('Failed to load bills for dashboard category filter:', e);
    }
  }

  const filteredBills = filterBillsByTimeline(DASH_CATEGORY_BILLS, period, from, to);
  const summary = ExportEngine.computeCategorySummary(filteredBills);

  const periodLabelMap = {
    'this_month': 'This Month',
    'last_month': 'Last Month',
    'last_3_months': 'Last 3 Months',
    'today': 'Today',
    'this_week': 'This Week',
    'fy': 'FY 2026-27',
    'all': 'All Time',
    'custom': (from && to) ? `${from} to ${to}` : 'Custom Range'
  };
  const labelText = periodLabelMap[period] || period;

  if ($('dashCatFilterSummary')) {
    $('dashCatFilterSummary').textContent = labelText;
  }
  if ($('dashCatBillsCount')) {
    $('dashCatBillsCount').textContent = `(${filteredBills.length} ${filteredBills.length === 1 ? 'bill' : 'bills'})`;
  }

  LAST_DASH_SUMMARY = summary;
  LAST_DASH_LABEL = labelText;
  sortDashCategoryData();
  $('dashCategorySummaryBody').innerHTML = renderCategoryAndItemRows(LAST_DASH_SUMMARY, labelText);
}

let LAST_DASH_SUMMARY = null;
let LAST_DASH_LABEL = '';
const DASH_SORT_STATE = { key: 'total', dir: 'desc' };

function sortDashCategoryData() {
  if (!LAST_DASH_SUMMARY || !LAST_DASH_SUMMARY.categories) return;
  const { key, dir } = DASH_SORT_STATE;
  updateSortIcons('thSort_dash_', key, dir);

  const totalsRow = LAST_DASH_SUMMARY.categories.find(c => c.isTotal);
  const dataRows = LAST_DASH_SUMMARY.categories.filter(c => !c.isTotal);

  dataRows.sort((a, b) => {
    let vA = 0, vB = 0;
    if (key === 'name') {
      const r = String(a.name || '').localeCompare(String(b.name || ''));
      return dir === 'desc' ? -r : r;
    } else if (key === 'qty') {
      vA = a.qty || 0; vB = b.qty || 0;
    } else if (key === 'cash') {
      vA = a.cash || 0; vB = b.cash || 0;
    } else if (key === 'upi') {
      vA = a.bank || 0; vB = b.bank || 0;
    } else if (key === 'share') {
      vA = parseFloat(a.pct) || 0; vB = parseFloat(b.pct) || 0;
    } else {
      vA = a.total || 0; vB = b.total || 0;
    }
    return dir === 'desc' ? (vB - vA) : (vA - vB);
  });

  LAST_DASH_SUMMARY.categories = totalsRow ? [...dataRows, totalsRow] : dataRows;
}

function sortDashCategoryTable(key) {
  updateSortState(DASH_SORT_STATE, key, ['total', 'cash', 'upi', 'qty', 'share']);
  sortDashCategoryData();
  if ($('dashCategorySummaryBody')) {
    $('dashCategorySummaryBody').innerHTML = renderCategoryAndItemRows(LAST_DASH_SUMMARY, LAST_DASH_LABEL);
  }
}

function exportCategorySummaryExcel() {
  const period = $('dashCatFilterPeriod') ? $('dashCatFilterPeriod').value : 'this_month';
  const from = $('dashCatDateFrom') ? $('dashCatDateFrom').value : '';
  const to = $('dashCatDateTo') ? $('dashCatDateTo').value : '';
  const filteredBills = filterBillsByTimeline(DASH_CATEGORY_BILLS, period, from, to);

  const label = $('dashCatFilterSummary') ? $('dashCatFilterSummary').textContent : period;
  if (!filteredBills || filteredBills.length === 0) {
    alert(`No sales data found to export for period: ${label}`);
    return;
  }
  ExportEngine.exportCategorySummaryToExcel(filteredBills, label);
}

// Explicitly register on window to ensure inline HTML handlers always find them
window.filterBillsByTimeline = filterBillsByTimeline;
window.renderCategoryAndItemRows = renderCategoryAndItemRows;
window.onDashCategoryPeriodChange = onDashCategoryPeriodChange;
window.selectDashCategoryPeriod = selectDashCategoryPeriod;
window.applyDashCategoryFilter = applyDashCategoryFilter;
window.exportCategorySummaryExcel = exportCategorySummaryExcel;

// --------------------------------------------------------------------------
// 6. Inventory, Categories & Catalog Management
// --------------------------------------------------------------------------
let CATEGORIES = [];

async function loadCategories() {
  try {
    const cats = await api('GET', '/api/categories');
    if (Array.isArray(cats)) {
      CATEGORIES = cats;
      renderCategoryUI();
    }
  } catch (err) {
    console.warn('Failed to load categories:', err);
  }
}

function renderCategoryUI() {
  // 1. Populate POS category pills
  const pillsContainer = $('categoryPills');
  if (pillsContainer && CATEGORIES.length > 0) {
    const activePill = pillsContainer.querySelector('.pill-btn.active');
    const currentActiveCat = activePill ? (activePill.getAttribute('data-cat') || 'all') : (ACTIVE_CATEGORY || 'all');

    let html = `<button class="pill-btn ${currentActiveCat.toLowerCase() === 'all' ? 'active' : ''}" data-cat="all">All Oils & Items</button>`;
    CATEGORIES.forEach(c => {
      const isAct = currentActiveCat.toLowerCase() === c.name.toLowerCase();
      const label = c.nameTa ? `${escapeHtml(c.name)} / ${escapeHtml(c.nameTa)}` : escapeHtml(c.name);
      html += `<button class="pill-btn ${isAct ? 'active' : ''}" data-cat="${escapeHtml(c.name)}">${label}</button>`;
    });
    pillsContainer.innerHTML = html;
  }

  // 2. Populate Product Modal Category Dropdown
  const mpSelect = $('mpCategory');
  if (mpSelect && CATEGORIES.length > 0) {
    const currentVal = mpSelect.value;
    mpSelect.innerHTML = CATEGORIES.map(c => {
      const label = c.nameTa ? `${escapeHtml(c.name)} / ${escapeHtml(c.nameTa)}` : escapeHtml(c.name);
      return `<option value="${escapeHtml(c.name)}">${label}</option>`;
    }).join('');
    if (currentVal) mpSelect.value = currentVal;
  }

  // 3. Populate Inventory Table Filter Dropdown
  const invSelect = $('invCategoryFilter');
  if (invSelect && CATEGORIES.length > 0) {
    const currentVal = invSelect.value || 'all';
    let invHtml = '<option value="all">All Categories</option>';
    CATEGORIES.forEach(c => {
      invHtml += `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`;
    });
    invSelect.innerHTML = invHtml;
    invSelect.value = currentVal;
  }
}

function filterInventoryByCategory() {
  loadInventoryTable();
}

let CATEGORIES_CACHE = [];

function openAddCategoryModal() {
  openManageCategoriesModal();
  resetCategoryForm();
}

async function openManageCategoriesModal() {
  const modal = $('manageCategoriesModal');
  if (!modal) return;
  modal.classList.add('active');
  resetCategoryForm();
  await refreshManageCategoriesList();
}

function closeManageCategoriesModal() {
  const modal = $('manageCategoriesModal');
  if (modal) modal.classList.remove('active');
}

function resetCategoryForm() {
  if ($('catFormTitle')) $('catFormTitle').textContent = '➕ Add New Category';
  if ($('editCatId')) $('editCatId').value = '';
  if ($('newCatNameEn')) $('newCatNameEn').value = '';
  if ($('newCatNameTa')) $('newCatNameTa').value = '';
  if ($('btnCancelCatEdit')) $('btnCancelCatEdit').style.display = 'none';
  if ($('btnSaveCategory')) $('btnSaveCategory').textContent = '💾 Save Category';
}

async function refreshManageCategoriesList() {
  const tbody = $('categoryTableBody');
  if (tbody) {
    tbody.innerHTML = '<tr><td colspan="4" class="center muted-text" style="padding:14px;">Loading categories...</td></tr>';
  }
  try {
    const cats = await api('GET', '/api/categories');
    CATEGORIES_CACHE = cats || [];
    renderCategoriesList(CATEGORIES_CACHE);
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="4" class="center text-danger">Failed to load categories: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function renderCategoriesList(cats) {
  const tbody = $('categoryTableBody');
  if (!tbody) return;

  if (!cats || cats.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="center muted-text" style="padding:16px;">No categories found.</td></tr>';
    return;
  }

  tbody.innerHTML = cats.map(c => `
    <tr>
      <td><b>${escapeHtml(c.name)}</b></td>
      <td style="color:#64748b;">${escapeHtml(c.nameTa || '—')}</td>
      <td class="center"><span class="badge" style="background:#f1f5f9; font-weight:700;">${c.productCount || 0}</span></td>
      <td class="center" style="white-space:nowrap;">
        <button class="btn btn-sm btn-outline" onclick="editCategoryCRUD('${escapeHtml(c.id)}')">✏️ Edit</button>
        <button class="btn btn-sm btn-outline text-danger" onclick="deleteCategoryCRUD('${escapeHtml(c.id)}', '${escapeHtml(c.name)}')">🗑️</button>
      </td>
    </tr>
  `).join('');
}

function editCategoryCRUD(id) {
  const c = CATEGORIES_CACHE.find(x => x.id === id);
  if (!c) return;

  if ($('catFormTitle')) $('catFormTitle').textContent = `✏️ Edit Category: ${c.name}`;
  if ($('editCatId')) $('editCatId').value = c.id;
  if ($('newCatNameEn')) $('newCatNameEn').value = c.name;
  if ($('newCatNameTa')) $('newCatNameTa').value = c.nameTa || '';
  if ($('btnCancelCatEdit')) $('btnCancelCatEdit').style.display = 'inline-block';
  if ($('btnSaveCategory')) $('btnSaveCategory').textContent = '💾 Update Category';

  if ($('newCatNameEn')) $('newCatNameEn').focus();
}

async function saveCategoryCRUD() {
  const id = ($('editCatId') ? $('editCatId').value.trim() : '') || undefined;
  const nameEn = $('newCatNameEn').value.trim();
  const nameTa = $('newCatNameTa').value.trim();

  if (!nameEn) {
    showToast('Please enter category name in English', 'error');
    return;
  }

  try {
    await api('POST', '/api/categories', { id: id, name: nameEn, nameTa: nameTa });
    showToast(`Category "${nameEn}" saved successfully!`, 'success');
    resetCategoryForm();
    await refreshManageCategoriesList();
    await loadCategories();
    if ($('mpCategory')) {
      $('mpCategory').value = nameEn;
    }
  } catch (err) {
    showToast('Failed to save category: ' + err.message, 'error');
  }
}

async function deleteCategoryCRUD(id, name) {
  if (!confirm(`Are you sure you want to delete category "${name}"? Any products currently in this category will be safely reassigned to "Other".`)) {
    return;
  }

  try {
    await api('DELETE', `/api/categories/${encodeURIComponent(id || name)}`);
    showToast(`Category "${name}" deleted`, 'success');
    resetCategoryForm();
    await refreshManageCategoriesList();
    await loadCategories();
  } catch (err) {
    showToast('Failed to delete category: ' + err.message, 'error');
  }
}

async function loadInventoryTable(fetchFromApi = true) {
  if (!IS_MASTER_MODE) return;
  try {
    if (fetchFromApi) {
      PRODUCTS = await api('GET', '/api/products');
      applyInventorySort();
    }
    updateSortIcons('thSort_inv_', TABLE_SORT_STATE.inventory.key, TABLE_SORT_STATE.inventory.dir);
    const tbody = $('inventoryTableBody');
    const catFilter = ($('invCategoryFilter') ? $('invCategoryFilter').value : 'all') || 'all';

    const filtered = (catFilter === 'all') 
      ? PRODUCTS 
      : PRODUCTS.filter(p => (p.category || '').toLowerCase() === catFilter.toLowerCase());

    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="10" class="center muted-text" style="padding:24px;">No products found in this category</td></tr>';
      return;
    }

    tbody.innerHTML = filtered.map(p => `
      <tr>
        <td>
          <b>${escapeHtml(p.nameEn)}</b>
          <div style="font-size:11px; color:#64748b;">${escapeHtml(p.nameTa || '')} • ${escapeHtml(p.variant || '')}</div>
        </td>
        <td><span class="chip-btn" style="background:#f1f5f9; font-size:11px;">${escapeHtml(p.category || '-')}</span></td>
        <td>${escapeHtml(p.hsn || '-')}</td>
        <td><code>${escapeHtml(p.barcode || '-')}</code></td>
        <td>${p.gstPct === 0 ? '<span class="badge" style="background:#e0f2fe; color:#0369a1; font-weight:700;">0% Exempt</span>' : p.gstPct + '%'}</td>
        <td>${formatINR(p.mrp)}</td>
        <td><b>${formatINR(p.price)}</b></td>
        <td><b style="color:${p.stock <= p.lowAlert ? '#ef4444' : '#1b5e20'}">${p.stock}</b> ${escapeHtml(p.unit || 'Bottle')}</td>
        <td>${formatINR(p.stock * p.price)}</td>
        <td>
          <button class="chip-btn" onclick="openProductModal('${p.id}')">Edit</button>
          <button class="chip-btn" style="color:#ef4444;" onclick="deleteProduct('${p.id}')">Del</button>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    console.error('Inventory load failed:', err);
  }
}

function openProductModal(id) {
  $('productModal').classList.add('active');
  if (id) {
    const p = PRODUCTS.find(x => x.id === id);
    if (!p) return;
    $('productModalTitle').textContent = 'Edit Product';
    $('mpId').value = p.id;
    $('mpNameEn').value = p.nameEn;
    $('mpNameTa').value = p.nameTa || '';
    $('mpCategory').value = p.category;
    $('mpVariant').value = p.variant;
    $('mpHsn').value = p.hsn || '';
    $('mpBarcode').value = p.barcode || '';
    $('mpGstPct').value = (p.gstPct !== undefined && p.gstPct !== null) ? p.gstPct : 5;
    $('mpPrice').value = p.price;
    $('mpMrp').value = p.mrp;
    $('mpStock').value = p.stock;
    $('mpLowAlert').value = p.lowAlert;
  } else {
    $('productModalTitle').textContent = 'Add New Product';
    $('mpId').value = '';
    $('mpNameEn').value = '';
    $('mpNameTa').value = '';
    $('mpVariant').value = '1 Litre';
    $('mpHsn').value = '1513';
    $('mpBarcode').value = '';
    $('mpGstPct').value = 5;
    $('mpPrice').value = '';
    $('mpMrp').value = '';
    $('mpStock').value = 50;
    $('mpLowAlert').value = 10;
  }
}

function closeProductModal() {
  $('productModal').classList.remove('active');
}

async function saveProductModal() {
  const rawGst = $('mpGstPct').value.trim();
  const gstVal = rawGst === '' ? 5 : (Number(rawGst) >= 0 ? Number(rawGst) : 0);

  const p = {
    id: $('mpId').value || undefined,
    nameEn: $('mpNameEn').value.trim(),
    nameTa: $('mpNameTa').value.trim(),
    category: $('mpCategory').value,
    variant: $('mpVariant').value.trim(),
    hsn: $('mpHsn').value.trim(),
    barcode: $('mpBarcode').value.trim(),
    gstPct: gstVal,
    price: Number($('mpPrice').value),
    mrp: Number($('mpMrp').value) || Number($('mpPrice').value),
    stock: Number($('mpStock').value) || 0,
    lowAlert: Number($('mpLowAlert').value) || 5,
    unit: 'Bottle'
  };

  if (!p.nameEn || isNaN(p.price) || p.price < 0) {
    alert('Please enter a valid product name and price.');
    return;
  }

  try {
    await api('POST', '/api/products', p);
    closeProductModal();
    await loadCategories();
    loadInventoryTable();
    PRODUCTS = await api('GET', '/api/products');
    renderProductsGrid();
  } catch (err) {
    alert('Failed to save product: ' + err.message);
  }
}

async function deleteProduct(id) {
  if (!confirm('Are you sure you want to delete this product?')) return;
  try {
    await api('DELETE', `/api/products/${id}`);
    await loadCategories();
    loadInventoryTable();
    PRODUCTS = await api('GET', '/api/products');
    renderProductsGrid();
  } catch (err) {
    alert('Delete failed: ' + err.message);
  }
}

// --------------------------------------------------------------------------
// Customer CRM & Comprehensive Purchase History Modals
// --------------------------------------------------------------------------
let CURRENT_HISTORY_QUERY = '';

let CURRENT_HISTORY_SUBTAB = 'purchases';
let CURRENT_LEDGER_DATA = null;
let CURRENT_HISTORY_FROM = '';
let CURRENT_HISTORY_TO = '';

async function openCustomerHistory(query, from, to) {
  if (!query) return;
  CURRENT_HISTORY_QUERY = query;
  CURRENT_HISTORY_FROM = from || '';
  CURRENT_HISTORY_TO = to || '';

  const modal = $('customerHistoryModal');
  if (!modal) return;
  modal.classList.add('active');

  // Ensure views are in sync with active subtab
  switchCustomerHistoryTab(CURRENT_HISTORY_SUBTAB, false);

  $('chCustName').textContent = 'Loading...';
  $('chCustPhone').textContent = '—';
  $('chCustGstin').textContent = '—';
  $('chCustAddress').textContent = '—';
  $('chRegBadge').textContent = 'Loading...';
  $('chRegBadge').style.background = '#94a3b8';
  $('chRegBadge').style.color = '#ffffff';
  $('chFirstVisit').textContent = '—';
  $('chLastVisit').textContent = '—';
  $('chKpiOrders').textContent = '0';
  $('chKpiSpend').textContent = '₹0.00';
  $('chKpiAvg').textContent = '₹0.00';
  $('chProductsTableBody').innerHTML = '<tr><td colspan="6" class="center muted-text" style="padding:20px;">Loading customer purchase history...</td></tr>';
  $('chBillsTableBody').innerHTML = '<tr><td colspan="6" class="center muted-text" style="padding:20px;">Loading invoices...</td></tr>';

  let url = `/api/customers/history?q=${encodeURIComponent(query)}`;
  if (from) url += `&from=${encodeURIComponent(from)}`;
  if (to) url += `&to=${encodeURIComponent(to)}`;

  try {
    const data = await api('GET', url);
    const c = data.customer || {};
    $('chCustName').textContent = c.name || 'Walk-in Customer';
    $('chCustPhone').textContent = c.phone || '—';
    $('chCustGstin').textContent = c.gstin || 'None (Consumer)';
    $('chCustAddress').textContent = (c.address || '') + (c.state ? `, ${c.state}` : '') || '—';

    if (data.isRegistered) {
      $('chRegBadge').textContent = '🟢 Registered Customer';
      $('chRegBadge').style.background = '#dcfce7';
      $('chRegBadge').style.color = '#15803d';
    } else {
      $('chRegBadge').textContent = '✨ New Customer';
      $('chRegBadge').style.background = '#fef3c7';
      $('chRegBadge').style.color = '#b45309';
    }

    $('chFirstVisit').textContent = data.firstVisitDate || 'Today';
    $('chLastVisit').textContent = data.lastVisitDate || 'Today';

    $('chKpiOrders').textContent = data.totalBillsCount || 0;
    $('chKpiSpend').textContent = formatINR(data.totalSpent || 0);
    $('chKpiAvg').textContent = formatINR(data.avgBillValue || 0);

    // Render Product-wise purchase breakdown
    const products = data.productSummary || [];
    if (products.length > 0) {
      $('chProductsTableBody').innerHTML = products.map(p => `
        <tr>
          <td><b>${escapeHtml(p.nameEn)}</b> ${p.nameTa ? `<small style="color:#64748b;">(${escapeHtml(p.nameTa)})</small>` : ''}</td>
          <td><span class="chip-btn" style="background:#f1f5f9; font-size:11px;">${escapeHtml(p.category || 'General')}</span></td>
          <td><b>${p.totalQty}</b></td>
          <td style="font-weight:700; color:#0f766e;">${formatINR(p.totalSpent)}</td>
          <td class="center">${p.ordersCount} orders</td>
          <td style="color:#64748b; font-size:11px;">${p.lastPurchasedDate || '—'}</td>
        </tr>
      `).join('');
    } else {
      $('chProductsTableBody').innerHTML = `<tr><td colspan="6" class="center muted-text" style="padding:18px;">No product purchases recorded in this period</td></tr>`;
    }

    // Render Invoices list
    const bills = data.bills || [];
    if (bills.length > 0) {
      $('chBillsTableBody').innerHTML = bills.map(b => `
        <tr>
          <td><b>${escapeHtml(b.billNo)}</b></td>
          <td>${b.date}</td>
          <td><span class="pay-mode-badge">${escapeHtml(b.payMode || 'Cash')}</span></td>
          <td>${(b.items || []).length} items</td>
          <td><b style="color:#1e3a8a;">${formatINR(b.grandTotal)}</b></td>
          <td class="center">
            <button class="btn btn-sm btn-outline" onclick="closeCustomerHistoryModal(); reprintBill('${b.id}', '80mm')">🧻 Print</button>
            <button class="btn btn-sm btn-outline" onclick="closeCustomerHistoryModal(); downloadBillPDF('${b.id}', '80mm')">📥 PDF</button>
          </td>
        </tr>
      `).join('');
    } else {
      $('chBillsTableBody').innerHTML = `<tr><td colspan="6" class="center muted-text" style="padding:18px;">No bills recorded in this period</td></tr>`;
    }

    // If currently on Ledger tab, fetch ledger data as well
    if (CURRENT_HISTORY_SUBTAB === 'ledger') {
      loadCustomerLedger(query, from, to);
    }

  } catch (err) {
    showToast('Failed to load customer history: ' + err.message, 'error');
    $('chProductsTableBody').innerHTML = `<tr><td colspan="6" class="center text-danger">Failed to load history</td></tr>`;
  }
}

function switchCustomerHistoryTab(tab, triggerLoad = true) {
  CURRENT_HISTORY_SUBTAB = tab;
  const btnPurchases = $('chTabBtnPurchases');
  const btnLedger = $('chTabBtnLedger');
  const viewPurchases = $('chViewPurchases');
  const viewLedger = $('chViewLedger');

  if (tab === 'ledger') {
    if (btnPurchases) {
      btnPurchases.style.borderBottom = '3px solid transparent';
      btnPurchases.style.color = '#64748b';
    }
    if (btnLedger) {
      btnLedger.style.borderBottom = '3px solid #134e19';
      btnLedger.style.color = '#134e19';
    }
    if (viewPurchases) viewPurchases.style.display = 'none';
    if (viewLedger) viewLedger.style.display = 'block';

    if (triggerLoad) {
      loadCustomerLedger(CURRENT_HISTORY_QUERY, CURRENT_HISTORY_FROM, CURRENT_HISTORY_TO);
    }
  } else {
    if (btnPurchases) {
      btnPurchases.style.borderBottom = '3px solid #134e19';
      btnPurchases.style.color = '#134e19';
    }
    if (btnLedger) {
      btnLedger.style.borderBottom = '3px solid transparent';
      btnLedger.style.color = '#64748b';
    }
    if (viewPurchases) viewPurchases.style.display = 'block';
    if (viewLedger) viewLedger.style.display = 'none';
  }
}

async function loadCustomerLedger(query, from, to) {
  if (!query) return;
  const tbody = $('chLedgerTableBody');
  if (tbody) tbody.innerHTML = '<tr><td colspan="7" class="center muted-text" style="padding:20px;">Loading customer statement & ledger...</td></tr>';

  let url = `/api/customers/ledger?q=${encodeURIComponent(query)}`;
  if (from) url += `&from=${encodeURIComponent(from)}`;
  if (to) url += `&to=${encodeURIComponent(to)}`;

  try {
    const data = await api('GET', url);
    CURRENT_LEDGER_DATA = data;
    renderCustomerLedger(data);
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="center text-danger" style="padding:16px;">Failed to load ledger: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function renderCustomerLedger(ledger) {
  if (!ledger) return;

  $('chLedgerOpening').textContent = formatINR(ledger.openingBalance || 0);
  $('chLedgerDebit').textContent = formatINR(ledger.totalDebit || 0);
  $('chLedgerCredit').textContent = formatINR(ledger.totalCredit || 0);

  const balEl = $('chLedgerBalance');
  const balTypeEl = $('chLedgerBalType');
  const balVal = ledger.closingBalance || 0;

  if (balTypeEl) balTypeEl.textContent = ledger.balanceType || (balVal >= 0 ? 'Debit Balance' : 'Credit Balance');
  if (balEl) {
    balEl.textContent = formatINR(Math.abs(balVal));
    if (balVal > 0.005) {
      balEl.style.color = '#b45309'; // Pending Debit (receivable)
    } else if (balVal < -0.005) {
      balEl.style.color = '#047857'; // Credit (advance)
    } else {
      balEl.style.color = '#15803d'; // Settled (0)
    }
  }

  const tbody = $('chLedgerTableBody');
  if (!tbody) return;

  let rows = [];

  // Opening Balance Row
  if (ledger.openingBalance) {
    rows.push(`
      <tr style="background:#f8fafc; font-style:italic;">
        <td style="color:#64748b;">${ledger.fromDate || ''}</td>
        <td style="color:#64748b;">—</td>
        <td><b>Opening Balance (கையிருப்பு இருப்பு)</b></td>
        <td class="right">${ledger.openingBalance > 0 ? formatINR(ledger.openingBalance) : ''}</td>
        <td class="right">${ledger.openingBalance < 0 ? formatINR(Math.abs(ledger.openingBalance)) : ''}</td>
        <td class="right" style="font-weight:700;">${formatINR(ledger.openingBalance)}</td>
        <td class="center">—</td>
      </tr>
    `);
  }

  // Ledger Entries
  (ledger.entries || []).forEach(e => {
    const isPayment = e.type === 'payment';
    const canDelete = isPayment && e.refId && e.refId.startsWith('cpmt');
    rows.push(`
      <tr>
        <td style="white-space:nowrap; font-size:11px;">${e.date}</td>
        <td><b>${escapeHtml(e.vchNo || '—')}</b></td>
        <td>${escapeHtml(e.particulars || '—')}</td>
        <td class="right" style="font-weight:${e.debit > 0 ? '700' : 'normal'}; color:${e.debit > 0 ? '#1e3a8a' : '#64748b'};">${e.debit > 0 ? formatINR(e.debit) : ''}</td>
        <td class="right" style="font-weight:${e.credit > 0 ? '700' : 'normal'}; color:${e.credit > 0 ? '#065f46' : '#64748b'};">${e.credit > 0 ? formatINR(e.credit) : ''}</td>
        <td class="right" style="font-weight:700; color:#0f172a;">${formatINR(e.balance)}</td>
        <td class="center">
          ${canDelete ? `<button class="btn btn-sm btn-outline text-danger" title="Delete Payment Receipt" onclick="deleteCustomerPaymentRecord('${e.refId}')">🗑</button>` : '—'}
        </td>
      </tr>
    `);
  });

  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="center muted-text" style="padding:20px;">No transactions recorded for this customer in this period.</td></tr>';
  } else {
    tbody.innerHTML = rows.join('');
  }
}

function openRecordPaymentModal() {
  const custName = $('chCustName') ? $('chCustName').textContent : '';
  const custPhone = $('chCustPhone') ? $('chCustPhone').textContent : '';

  $('rpCustName').value = custName;
  $('rpCustPhone').value = (custPhone === '—' ? '' : custPhone);

  const today = new Date().toISOString().slice(0, 10);
  $('rpDate').value = today;
  $('rpAmount').value = '';
  $('rpReceiptNo').value = `RCPT-${today.replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
  $('rpPayMode').value = 'Bank Transfer';
  $('rpBankName').value = 'The Karur Vysya Bank';
  $('rpRefNo').value = '';
  $('rpNote').value = '';

  const modal = $('recordPaymentModal');
  if (modal) modal.classList.add('active');
}

function closeRecordPaymentModal() {
  const modal = $('recordPaymentModal');
  if (modal) modal.classList.remove('active');
}

function onPaymentModeChange(val) {
  const bankGroup = $('rpBankGroup');
  if (!bankGroup) return;
  if (val === 'Cash') {
    bankGroup.style.display = 'none';
  } else {
    bankGroup.style.display = 'block';
  }
}

async function saveCustomerPaymentRecord(event) {
  if (event) event.preventDefault();

  const payload = {
    customerName: $('rpCustName').value.trim(),
    customerPhone: $('rpCustPhone').value.trim(),
    receiptNo: $('rpReceiptNo').value.trim(),
    date: $('rpDate').value,
    amount: parseFloat($('rpAmount').value) || 0,
    payMode: $('rpPayMode').value,
    bankName: $('rpBankName').value.trim(),
    refNo: $('rpRefNo').value.trim(),
    note: $('rpNote').value.trim()
  };

  if (!payload.customerName && !payload.customerPhone) {
    showToast('Customer name or phone is required', 'error');
    return;
  }
  if (payload.amount <= 0) {
    showToast('Please enter a valid payment amount', 'error');
    return;
  }

  try {
    await api('POST', '/api/customers/payments', payload);
    showToast('Payment receipt recorded successfully', 'success');
    closeRecordPaymentModal();
    // Reload ledger
    loadCustomerLedger(CURRENT_HISTORY_QUERY, CURRENT_HISTORY_FROM, CURRENT_HISTORY_TO);
  } catch (err) {
    showToast('Failed to record payment: ' + err.message, 'error');
  }
}

async function deleteCustomerPaymentRecord(id) {
  if (!confirm('Are you sure you want to delete this payment receipt? This will adjust the customer balance.')) {
    return;
  }
  try {
    await api('DELETE', `/api/customers/payments/${encodeURIComponent(id)}`);
    showToast('Payment receipt deleted', 'success');
    loadCustomerLedger(CURRENT_HISTORY_QUERY, CURRENT_HISTORY_FROM, CURRENT_HISTORY_TO);
  } catch (err) {
    showToast('Failed to delete payment: ' + err.message, 'error');
  }
}

function exportCustomerLedgerExcel() {
  if (!CURRENT_LEDGER_DATA) {
    showToast('No customer ledger data loaded to export', 'error');
    return;
  }
  if (typeof ExportEngine !== 'undefined' && ExportEngine.exportCustomerLedgerToExcel) {
    ExportEngine.exportCustomerLedgerToExcel(CURRENT_LEDGER_DATA, SETTINGS);
  } else {
    showToast('Excel export engine not available', 'error');
  }
}

function printCustomerLedgerStatement() {
  if (!CURRENT_LEDGER_DATA) {
    showToast('No customer ledger data loaded to print', 'error');
    return;
  }
  if (typeof PrintEngine !== 'undefined' && PrintEngine.printCustomerLedger) {
    PrintEngine.printCustomerLedger(CURRENT_LEDGER_DATA, SETTINGS);
  } else {
    showToast('Print engine not available', 'error');
  }
}

function closeCustomerHistoryModal() {
  const modal = $('customerHistoryModal');
  if (modal) modal.classList.remove('active');
}

function onCustomerHistoryPeriodChange(val) {
  const customRow = $('chFilterCustomRow');
  if (val === 'custom') {
    if (customRow) customRow.style.display = 'inline-flex';
    return;
  }
  if (customRow) customRow.style.display = 'none';

  const today = new Date();
  if (val === 'all') {
    openCustomerHistory(CURRENT_HISTORY_QUERY);
  } else if (val === 'this_month') {
    const ym = today.toISOString().slice(0, 7);
    const from = `${ym}-01`;
    const to = today.toISOString().slice(0, 10);
    openCustomerHistory(CURRENT_HISTORY_QUERY, from, to);
  } else if (val === 'last_month') {
    const prev = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const ym = prev.toISOString().slice(0, 7);
    const lastDay = new Date(prev.getFullYear(), prev.getMonth() + 1, 0).getDate();
    const from = `${ym}-01`;
    const to = `${ym}-${lastDay < 10 ? '0' + lastDay : lastDay}`;
    openCustomerHistory(CURRENT_HISTORY_QUERY, from, to);
  }
}

function applyCustomerHistoryCustomDate() {
  const from = $('chFilterFrom').value;
  const to = $('chFilterTo').value;
  if (!from || !to) {
    showToast('Please select both from and to dates', 'error');
    return;
  }
  openCustomerHistory(CURRENT_HISTORY_QUERY, from, to);
}

let customerDirectorySearchTimeout = null;

async function openCustomerDirectoryModal() {
  const modal = $('customerDirectoryModal');
  if (!modal) return;
  modal.classList.add('active');
  if ($('cdSearchInput')) $('cdSearchInput').value = '';
  loadCustomerDirectory();
}

function closeCustomerDirectoryModal() {
  const modal = $('customerDirectoryModal');
  if (modal) modal.classList.remove('active');
}

// --------------------------------------------------------------------------
// Master Customers Page & Full Customer CRUD
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// Generic Table Sorting State & Controller
// --------------------------------------------------------------------------
const TABLE_SORT_STATE = {
  customers: { key: 'name', dir: 'asc' },
  bills: { key: 'date', dir: 'desc' },
  returns: { key: 'date', dir: 'desc' },
  inventory: { key: 'nameEn', dir: 'asc' },
  purchases: { key: 'date', dir: 'desc' },
  expenses: { key: 'date', dir: 'desc' },
  stockMoves: { key: 'date', dir: 'desc' }
};

let PURCHASES_DATA = [];
let EXPENSES_DATA = [];
let STOCK_MOVES_DATA = [];
let RETURNS_DATA = [];

function updateSortIcons(prefix, activeKey, activeDir) {
  const icons = document.querySelectorAll('[id^="' + prefix + '"]');
  icons.forEach(icon => {
    const th = icon.closest('th');
    if (icon.id === prefix + activeKey) {
      icon.textContent = activeDir === 'asc' ? '▲' : '▼';
      if (th) {
        th.classList.remove('sort-asc', 'sort-desc');
        th.classList.add(activeDir === 'asc' ? 'sort-asc' : 'sort-desc');
      }
    } else {
      icon.textContent = '↕';
      if (th) {
        th.classList.remove('sort-asc', 'sort-desc');
      }
    }
  });
}

function genericComparator(a, b, key, dir) {
  let valA = a[key];
  let valB = b[key];

  if (valA === undefined || valA === null) valA = '';
  if (valB === undefined || valB === null) valB = '';

  if (typeof valA === 'string') valA = valA.toLowerCase().trim();
  if (typeof valB === 'string') valB = valB.toLowerCase().trim();

  let res = 0;
  if (typeof valA === 'number' && typeof valB === 'number') {
    res = valA - valB;
  } else {
    res = String(valA).localeCompare(String(valB), undefined, { numeric: true, sensitivity: 'base' });
  }

  return dir === 'desc' ? -res : res;
}

function updateSortState(state, key, descDefaultKeys) {
  if (state.key === key) {
    state.dir = state.dir === 'asc' ? 'desc' : 'asc';
  } else {
    state.key = key;
    state.dir = descDefaultKeys.includes(key) ? 'desc' : 'asc';
  }
}

// 1. Customers Sorting (Name, Mobile, Orders, Spent, Balance, etc.)
function applyCustomersSort() {
  const state = TABLE_SORT_STATE.customers;
  updateSortIcons('thSort_cust_', state.key, state.dir);

  CUSTOMERS_PAGE_DATA.sort((a, b) => {
    if (state.key === 'type') {
      const typeA = a.gstin && a.gstin.trim() ? 'b2b wholesale' : 'retail consumer';
      const typeB = b.gstin && b.gstin.trim() ? 'b2b wholesale' : 'retail consumer';
      const res = typeA.localeCompare(typeB);
      return state.dir === 'desc' ? -res : res;
    }
    return genericComparator(a, b, state.key, state.dir);
  });
}

function sortCustomersTable(key) {
  updateSortState(TABLE_SORT_STATE.customers, key, ['totalSpent', 'billsCount', 'balance']);
  applyCustomersSort();
  renderCustomersPageTable(CUSTOMERS_PAGE_DATA);
}

// 2. Sales & Invoices Sorting (Default by Date DESC, with Bill No, Customer, Amount, etc.)
function sortBillsTable(key) {
  updateSortState(TABLE_SORT_STATE.bills, key, ['date', 'grandTotal', 'subtotal', 'tax']);
  const state = TABLE_SORT_STATE.bills;
  updateSortIcons('thSort_bill_', state.key, state.dir);

  ALL_BILLS.sort((a, b) => {
    if (key === 'customer') {
      const nameA = (a.customer && a.customer.name) || '';
      const nameB = (b.customer && b.customer.name) || '';
      const res = nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
      return state.dir === 'desc' ? -res : res;
    }
    if (key === 'type') {
      const typeA = a.gstOn ? 'gst' : 'cash';
      const typeB = b.gstOn ? 'gst' : 'cash';
      const res = typeA.localeCompare(typeB);
      return state.dir === 'desc' ? -res : res;
    }
    if (key === 'tax') {
      const res = (a.gstAmt || 0) - (b.gstAmt || 0);
      return state.dir === 'desc' ? -res : res;
    }
    return genericComparator(a, b, key, state.dir);
  });

  renderBillsTableDirect(ALL_BILLS);
}

// 3. Returns & Credit Notes Sorting
function sortReturnsTable(key) {
  updateSortState(TABLE_SORT_STATE.returns, key, ['date', 'refundTotal', 'taxAmt']);
  const state = TABLE_SORT_STATE.returns;
  updateSortIcons('thSort_ret_', state.key, state.dir);

  RETURNS_DATA.sort((a, b) => {
    if (key === 'customer') {
      const nameA = (a.customer && a.customer.name) || '';
      const nameB = (b.customer && b.customer.name) || '';
      const res = nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
      return state.dir === 'desc' ? -res : res;
    }
    if (key === 'taxAmt') {
      const res = (a.gstAmt || 0) - (b.gstAmt || 0);
      return state.dir === 'desc' ? -res : res;
    }
    return genericComparator(a, b, key, state.dir);
  });

  renderReturnsTableDirect(RETURNS_DATA);
}

// 4. Inventory Catalog Sorting
function applyInventorySort() {
  const state = TABLE_SORT_STATE.inventory;
  updateSortIcons('thSort_inv_', state.key, state.dir);

  PRODUCTS.sort((a, b) => {
    if (state.key === 'stockValue') {
      const valA = (a.stock || 0) * (a.price || 0);
      const valB = (b.stock || 0) * (b.price || 0);
      const res = valA - valB;
      return state.dir === 'desc' ? -res : res;
    }
    return genericComparator(a, b, state.key, state.dir);
  });
}

function sortInventoryTable(key) {
  updateSortState(TABLE_SORT_STATE.inventory, key, ['price', 'mrp', 'stock', 'stockValue', 'gstPct']);
  applyInventorySort();
  loadInventoryTable(false); // pass false to avoid re-fetching
}

// 5. Purchases Sorting
function applyPurchasesSort() {
  const state = TABLE_SORT_STATE.purchases;
  updateSortIcons('thSort_pu_', state.key, state.dir);
  PURCHASES_DATA.sort((a, b) => genericComparator(a, b, state.key, state.dir));
}

function sortPurchasesTable(key) {
  updateSortState(TABLE_SORT_STATE.purchases, key, ['date', 'cost', 'qty']);
  applyPurchasesSort();
  renderPurchasesTableDirect(PURCHASES_DATA);
}

// 6. Expenses Sorting
function applyExpensesSort() {
  const state = TABLE_SORT_STATE.expenses;
  updateSortIcons('thSort_ex_', state.key, state.dir);
  EXPENSES_DATA.sort((a, b) => genericComparator(a, b, state.key, state.dir));
}

function sortExpensesTable(key) {
  updateSortState(TABLE_SORT_STATE.expenses, key, ['date', 'amount']);
  applyExpensesSort();
  renderExpensesTableDirect(EXPENSES_DATA);
}

// 7. Stock Moves Sorting
function applyStockMovesSort() {
  const state = TABLE_SORT_STATE.stockMoves;
  updateSortIcons('thSort_move_', state.key, state.dir);

  STOCK_MOVES_DATA.sort((a, b) => {
    if (state.key === 'item') {
      const pA = PRODUCTS.find(x => x.id === a.productId);
      const pB = PRODUCTS.find(x => x.id === b.productId);
      const nameA = pA ? pA.nameEn : (a.productId || '');
      const nameB = pB ? pB.nameEn : (b.productId || '');
      const res = nameA.localeCompare(nameB);
      return state.dir === 'desc' ? -res : res;
    }
    if (state.key === 'delta') {
      const res = (a.qty || 0) - (b.qty || 0);
      return state.dir === 'desc' ? -res : res;
    }
    return genericComparator(a, b, state.key, state.dir);
  });
}

function sortStockMovesTable(key) {
  updateSortState(TABLE_SORT_STATE.stockMoves, key, ['date', 'delta']);
  applyStockMovesSort();
  renderStockMovesDirect(STOCK_MOVES_DATA);
}

let CUSTOMERS_PAGE_DATA = [];
let customersSearchTimeout = null;

async function loadCustomersPage(searchQuery = '') {
  const tbody = $('customersTableBody');
  if (tbody) {
    tbody.innerHTML = '<tr><td colspan="8" class="center muted-text" style="padding:24px;">Loading customers directory...</td></tr>';
  }

  let url = '/api/customers/directory?limit=250';
  if (searchQuery) {
    url += `&q=${encodeURIComponent(searchQuery)}`;
  }

  try {
    const list = await api('GET', url);
    CUSTOMERS_PAGE_DATA = list || [];

    // Compute KPI metrics
    const totalCount = CUSTOMERS_PAGE_DATA.length;
    const totalSpend = CUSTOMERS_PAGE_DATA.reduce((sum, c) => sum + (c.totalSpent || 0), 0);
    const totalDue = CUSTOMERS_PAGE_DATA.reduce((sum, c) => sum + (c.balance > 0 ? c.balance : 0), 0);

    if ($('cpKpiTotalCustomers')) $('cpKpiTotalCustomers').textContent = totalCount;
    if ($('cpKpiTotalSpend')) $('cpKpiTotalSpend').textContent = formatINR(totalSpend);
    if ($('cpKpiTotalDue')) $('cpKpiTotalDue').textContent = formatINR(totalDue);

    applyCustomersSort();
    renderCustomersPageTable(CUSTOMERS_PAGE_DATA);
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="8" class="center text-danger" style="padding:20px;">Failed to load customers: ${escapeHtml(err.message)}</td></tr>`;
    }
  }
}

let CUSTOMERS_ACTIVE_FILTER = 'all';

function setCustomersFilter(filterType, btn) {
  CUSTOMERS_ACTIVE_FILTER = filterType || 'all';
  const pills = document.querySelectorAll('#custFilterPills .filter-pill');
  pills.forEach(p => p.classList.remove('active'));
  if (btn) btn.classList.add('active');
  renderCustomersPageTable(CUSTOMERS_PAGE_DATA);
}

function renderCustomersPageTable(list) {
  const tbody = $('customersTableBody');
  updateSortIcons('thSort_cust_', TABLE_SORT_STATE.customers.key, TABLE_SORT_STATE.customers.dir);
  if (!tbody) return;

  let filtered = list || [];
  if (CUSTOMERS_ACTIVE_FILTER === 'due') {
    filtered = filtered.filter(c => (c.balance || 0) > 0.005);
  } else if (CUSTOMERS_ACTIVE_FILTER === 'b2b') {
    filtered = filtered.filter(c => !!(c.gstin && c.gstin.trim()));
  } else if (CUSTOMERS_ACTIVE_FILTER === 'retail') {
    filtered = filtered.filter(c => !(c.gstin && c.gstin.trim()));
  }

  if (!filtered || filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="center muted-text" style="padding:24px;">No customers match this filter.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map(c => {
    const isB2B = !!(c.gstin && c.gstin.trim());
    const bal = c.balance || 0;
    let balColor = '#15803d'; // 0 / settled
    let balLabel = '₹0.00';
    if (bal > 0.005) {
      balColor = '#b45309'; // Due / receivable
      balLabel = `Due: ${formatINR(bal)}`;
    } else if (bal < -0.005) {
      balColor = '#047857'; // Advance
      balLabel = `Adv: ${formatINR(Math.abs(bal))}`;
    }

    const searchKey = escapeHtml(c.phone || c.name || '');

    return `
      <tr>
        <td>
          <b>${escapeHtml(c.name || 'Walk-in')}</b>
          ${c.isRegistered ? '<span class="badge" style="background:#dcfce7; color:#15803d; font-size:10px; margin-left:6px;">Registered</span>' : '<span class="badge" style="background:#fef3c7; color:#b45309; font-size:10px; margin-left:6px;">New</span>'}
        </td>
        <td><code>${escapeHtml(c.phone || '—')}</code></td>
        <td>
          ${isB2B 
            ? `<span class="badge" style="background:#e0f2fe; color:#0369a1; font-weight:700;">B2B Wholesale</span><br><code style="font-size:11px;">${escapeHtml(c.gstin)}</code>` 
            : '<span class="badge" style="background:#f1f5f9; color:#475569;">Retail Consumer</span>'}
        </td>
        <td style="font-size:12px; color:#475569;">${escapeHtml((c.address || '') + (c.state ? `, ${c.state}` : '') || '—')}</td>
        <td class="center"><b>${c.billsCount || 0}</b></td>
        <td class="right" style="font-weight:700; color:#0f766e;">${formatINR(c.totalSpent)}</td>
        <td class="right" style="font-weight:700; color:${balColor};">${balLabel}</td>
        <td class="center" style="white-space:nowrap;">
          ${bal > 0.005 ? `<button class="btn btn-sm btn-primary" style="padding:4px 8px; font-size:11px;" onclick="openCustomerLedgerDirect('${searchKey}')" title="Collect Due Payment">💰 Collect</button>` : ''}
          <button class="btn btn-sm btn-outline" onclick="openCustomerLedgerDirect('${searchKey}')" title="View Customer Ledger & Statement">📜 Ledger</button>
          <button class="btn btn-sm btn-outline" onclick="openCustomerHistory('${searchKey}')" title="View CRM Purchase History">🛍️ History</button>
          <button class="btn btn-sm btn-outline" onclick="openEditCustomerModal('${escapeHtml(c.id)}')" title="Edit Customer Profile">✏️ Edit</button>
          <button class="btn btn-sm btn-outline text-danger" onclick="deleteCustomerProfile('${escapeHtml(c.id)}', '${escapeHtml(c.name)}')" title="Delete Customer">🗑️</button>
        </td>
      </tr>
    `;
  }).join('');
}

function openCustomerLedgerDirect(query) {
  openCustomerHistory(query);
  switchCustomerHistoryTab('ledger');
}

function onCustomersPageSearch(val) {
  clearTimeout(customersSearchTimeout);
  customersSearchTimeout = setTimeout(() => {
    loadCustomersPage(val.trim());
  }, 300);
}

function openAddCustomerModal() {
  $('ceModalTitle').textContent = '👤 Add New Customer';
  $('ceId').value = '';
  $('ceName').value = '';
  $('cePhone').value = '';
  $('ceGstin').value = '';
  $('ceAddress').value = '';
  $('ceState').value = 'Tamil Nadu';
  $('ceBtnSubmit').textContent = '💾 Save Customer';

  const modal = $('customerEditModal');
  if (modal) modal.classList.add('active');
  setTimeout(() => $('ceName').focus(), 100);
}

function openEditCustomerModal(id) {
  const c = CUSTOMERS_PAGE_DATA.find(x => x.id === id);
  if (!c) {
    showToast('Customer record not found', 'error');
    return;
  }

  $('ceModalTitle').textContent = '✏️ Edit Customer Profile';
  $('ceId').value = c.id || '';
  $('ceName').value = c.name || '';
  $('cePhone').value = c.phone || '';
  $('ceGstin').value = c.gstin || '';
  $('ceAddress').value = c.address || '';
  $('ceState').value = c.state || 'Tamil Nadu';
  $('ceBtnSubmit').textContent = '💾 Update Customer';

  const modal = $('customerEditModal');
  if (modal) modal.classList.add('active');
}

function closeCustomerEditModal() {
  const modal = $('customerEditModal');
  if (modal) modal.classList.remove('active');
}

async function saveCustomerProfile(event) {
  if (event) event.preventDefault();

  const payload = {
    id: $('ceId').value.trim() || undefined,
    name: $('ceName').value.trim(),
    phone: $('cePhone').value.trim(),
    gstin: $('ceGstin').value.trim().toUpperCase(),
    address: $('ceAddress').value.trim(),
    state: $('ceState').value.trim() || 'Tamil Nadu'
  };

  if (!payload.name) {
    showToast('Customer name is required', 'error');
    return;
  }
  if (!payload.phone) {
    showToast('Customer mobile phone is required', 'error');
    return;
  }

  try {
    await api('POST', '/api/customers', payload);
    showToast(`Customer "${payload.name}" saved successfully!`, 'success');
    closeCustomerEditModal();
    loadCustomersPage();
  } catch (err) {
    showToast('Failed to save customer: ' + err.message, 'error');
  }
}

async function deleteCustomerProfile(id, name) {
  if (!confirm(`Are you sure you want to delete customer "${name || id}"?`)) {
    return;
  }
  try {
    await api('DELETE', `/api/customers/${encodeURIComponent(id)}`);
    showToast(`Customer "${name}" deleted`, 'success');
    loadCustomersPage();
  } catch (err) {
    showToast('Failed to delete customer: ' + err.message, 'error');
  }
}

function onCustomerDirectorySearch(query) {
  clearTimeout(customerDirectorySearchTimeout);
  customerDirectorySearchTimeout = setTimeout(() => {
    loadCustomerDirectory(query);
  }, 200);
}

async function loadCustomerDirectory(query = '') {
  const tbody = $('customerDirectoryTableBody');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="7" class="center muted-text" style="padding:20px;">Loading customer directory...</td></tr>';

  try {
    const list = await api('GET', `/api/customers/directory?q=${encodeURIComponent(query)}&limit=60`);
    if (!list || list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="center muted-text" style="padding:24px;">No customers found matching search</td></tr>';
      return;
    }

    tbody.innerHTML = list.map(c => `
      <tr>
        <td><b>${escapeHtml(c.name)}</b></td>
        <td>📞 ${escapeHtml(c.phone || '—')}</td>
        <td>
          ${c.gstin ? `<span class="badge" style="background:#eff6ff; color:#1d4ed8; font-size:11px;">B2B: ${escapeHtml(c.gstin)}</span>` : '<span class="badge" style="background:#f1f5f9; color:#64748b; font-size:11px;">Retail Consumer</span>'}
        </td>
        <td class="center"><b>${c.billsCount}</b></td>
        <td style="font-weight:700; color:#15803d;">${formatINR(c.totalSpent)}</td>
        <td style="font-size:11px; color:#64748b;">${c.lastVisit || '—'}</td>
        <td class="center">
          <button class="btn btn-sm btn-primary" onclick="closeCustomerDirectoryModal(); openCustomerHistory('${c.phone || c.name}')">
            📊 Purchase History
          </button>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="center text-danger">Failed to load directory: ${err.message}</td></tr>`;
  }
}

// Quick Stock Adjustment
function openAdjustModal() {
  const sel = $('adjProductSelect');
  sel.innerHTML = PRODUCTS.map(p => `<option value="${p.id}">${p.nameEn} (Stock: ${p.stock})</option>`).join('');
  $('adjQty').value = '';
  $('adjNote').value = '';
  $('adjustModal').classList.add('active');
}

function closeAdjustModal() {
  $('adjustModal').classList.remove('active');
}

async function submitStockAdjustment() {
  const pid = $('adjProductSelect').value;
  const qty = Number($('adjQty').value);
  const type = $('adjType').value;
  const note = $('adjNote').value.trim();

  if (!pid || isNaN(qty) || qty === 0) {
    alert('Please specify a valid non-zero adjustment quantity.');
    return;
  }

  try {
    await api('POST', '/api/inventory/adjust', {
      productId: pid,
      qty,
      type,
      note
    });
    closeAdjustModal();
    loadInventoryTable();
    loadStockMoves();
    PRODUCTS = await api('GET', '/api/products');
    renderProductsGrid();
  } catch (err) {
    alert('Adjustment failed: ' + err.message);
  }
}

// --------------------------------------------------------------------------
// 7. Production Batching & Stock Ledger
// --------------------------------------------------------------------------
async function loadProductionTable() {
  if (!IS_MASTER_MODE) return;
  try {
    PRODUCTS = await api('GET', '/api/products');
    $('productionTableBody').innerHTML = PRODUCTS.map(p => `
      <tr>
        <td>
          <b>${p.nameEn}</b> (${p.variant})
          <div style="font-size:11px; color:#64748b;">${p.nameTa || ''}</div>
        </td>
        <td><b>${p.stock}</b> ${p.unit}</td>
        <td>
          <input type="number" min="0" value="0" class="prod-batch-qty" data-pid="${p.id}" style="width:100px; padding:6px; font-weight:bold;">
        </td>
      </tr>
    `).join('');
  } catch (err) {
    console.error('Production table load failed:', err);
  }
}

async function submitProductionBatch() {
  const inputs = document.querySelectorAll('.prod-batch-qty');
  const items = [];
  inputs.forEach(inp => {
    const qty = Number(inp.value) || 0;
    if (qty > 0) {
      items.push({ productId: inp.dataset.pid, qty });
    }
  });

  if (!items.length) {
    alert('Please enter quantities for at least one finished oil product.');
    return;
  }

  try {
    await api('POST', '/api/inventory/production', {
      date: $('prodBatchDate').value || new Date().toISOString().slice(0, 10),
      note: $('prodBatchNote').value || 'Processing Woodpress Crushing Batch',
      items
    });
    alert('✅ Finished oil stock credited successfully.');
    loadProductionTable();
    loadStockMoves();
    PRODUCTS = await api('GET', '/api/products');
    renderProductsGrid();
  } catch (err) {
    alert('Failed to commit production batch: ' + err.message);
  }
}

async function loadStockMoves() {
  if (!IS_MASTER_MODE) return;
  try {
    const moves = await api('GET', '/api/inventory/moves?limit=100');
    STOCK_MOVES_DATA = moves || [];
    applyStockMovesSort();
    renderStockMovesDirect(STOCK_MOVES_DATA);
  } catch (err) {
    console.error('Stock moves load failed:', err);
  }
}

function renderStockMovesDirect(list) {
  const tbody = $('stockMovesBody');
  if (!tbody) return;
  updateSortIcons('thSort_move_', TABLE_SORT_STATE.stockMoves.key, TABLE_SORT_STATE.stockMoves.dir);

  if (!list || !list.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="center muted-text" style="padding:16px;">No stock movements recorded yet</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(m => {
    const p = PRODUCTS.find(x => x.id === m.productId);
    return `
      <tr>
        <td>${m.date}</td>
        <td><b>${p ? escapeHtml(p.nameEn) : escapeHtml(m.productId)}</b></td>
        <td><span class="chip-btn">${escapeHtml(m.type)}</span></td>
        <td style="font-weight:bold; color:${m.qty >= 0 ? '#10b981' : '#ef4444'}">
          ${m.qty > 0 ? '+' : ''}${m.qty}
        </td>
        <td>${escapeHtml(m.note || '')}</td>
      </tr>
    `;
  }).join('');
}

// --------------------------------------------------------------------------
// 8. Purchases & Expenses Management
// --------------------------------------------------------------------------
async function loadPurchases() {
  if (!IS_MASTER_MODE) return;
  try {
    PURCHASES_DATA = (await api('GET', '/api/purchases')) || [];
    applyPurchasesSort();
    renderPurchasesTableDirect(PURCHASES_DATA);
  } catch (err) {
    console.error('Purchases load failed:', err);
  }
}

function renderPurchasesTableDirect(list) {
  const tbody = $('purchasesTableBody');
  if (!tbody) return;
  updateSortIcons('thSort_pu_', TABLE_SORT_STATE.purchases.key, TABLE_SORT_STATE.purchases.dir);

  if (!list || !list.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="center muted-text" style="padding:16px;">No procurement entries recorded yet</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(p => `
    <tr>
      <td>${p.date}</td>
      <td><b>${escapeHtml(p.item)}</b><br><small style="color:#64748b;">${escapeHtml(p.note || '')}</small></td>
      <td>${p.qty} ${escapeHtml(p.unit)}</td>
      <td><b>${formatINR(p.cost)}</b></td>
      <td>${escapeHtml(p.supplier || '-')}</td>
      <td>
        <button class="del-btn" onclick="deletePurchase('${p.id}')">✕</button>
      </td>
    </tr>
  `).join('');
}

async function savePurchase() {
  const item = $('puItem').value.trim();
  const cost = Number($('puCost').value);
  if (!item || isNaN(cost) || cost < 0) {
    alert('Please enter a valid item name and total cost.');
    return;
  }

  try {
    await api('POST', '/api/purchases', {
      date: $('puDate').value,
      supplier: $('puSupplier').value.trim(),
      item,
      qty: Number($('puQty').value) || 0,
      unit: $('puUnit').value,
      cost,
      note: $('puNote').value.trim()
    });
    $('puItem').value = '';
    $('puCost').value = '';
    $('puQty').value = '';
    loadPurchases();
    loadDashboard();
  } catch (err) {
    alert('Failed to save purchase: ' + err.message);
  }
}

async function deletePurchase(id) {
  if (!confirm('Delete purchase entry?')) return;
  try {
    await api('DELETE', `/api/purchases/${id}`);
    loadPurchases();
    loadDashboard();
  } catch (err) {
    alert('Delete failed: ' + err.message);
  }
}

async function loadExpenses() {
  if (!IS_MASTER_MODE) return;
  try {
    EXPENSES_DATA = (await api('GET', '/api/expenses')) || [];
    applyExpensesSort();
    renderExpensesTableDirect(EXPENSES_DATA);
  } catch (err) {
    console.error('Expenses load failed:', err);
  }
}

function renderExpensesTableDirect(list) {
  const tbody = $('expensesTableBody');
  if (!tbody) return;
  updateSortIcons('thSort_ex_', TABLE_SORT_STATE.expenses.key, TABLE_SORT_STATE.expenses.dir);

  if (!list || !list.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="center muted-text" style="padding:16px;">No operational overheads recorded yet</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(e => `
    <tr>
      <td>${e.date}</td>
      <td><b>${escapeHtml(e.head)}</b></td>
      <td><b>${formatINR(e.amount)}</b></td>
      <td>${escapeHtml(e.note || '-')}</td>
      <td>
        <button class="del-btn" onclick="deleteExpense('${e.id}')">✕</button>
      </td>
    </tr>
  `).join('');
}

async function saveExpense() {
  const amt = Number($('exAmt').value);
  if (isNaN(amt) || amt <= 0) {
    alert('Please enter a valid expense amount.');
    return;
  }

  try {
    await api('POST', '/api/expenses', {
      date: $('exDate').value,
      head: $('exHead').value,
      amount: amt,
      note: $('exNote').value.trim()
    });
    $('exAmt').value = '';
    $('exNote').value = '';
    loadExpenses();
    loadDashboard();
  } catch (err) {
    alert('Failed to save expense: ' + err.message);
  }
}

async function deleteExpense(id) {
  if (!confirm('Delete expense entry?')) return;
  try {
    await api('DELETE', `/api/expenses/${id}`);
    loadExpenses();
    loadDashboard();
  } catch (err) {
    alert('Delete failed: ' + err.message);
  }
}

// --------------------------------------------------------------------------
// 9. Sales Register, Invoices & Multi-Format Exports
// --------------------------------------------------------------------------
async function loadBills() {
  if (!IS_MASTER_MODE) return;
  try {
    const from = $('filterFrom').value;
    const to = $('filterTo').value;
    const q = [];
    if (from) q.push(`from=${from}`);
    if (to) q.push(`to=${to}`);

    ALL_BILLS = (await api('GET', '/api/bills' + (q.length ? '?' + q.join('&') : ''))) || [];
    // Ensure default ordering is by date DESC, then created_at DESC
    ALL_BILLS.sort((a, b) => {
      const dComp = (b.date || '').localeCompare(a.date || '');
      if (dComp !== 0) return dComp;
      return (b.createdAt || '').localeCompare(a.createdAt || '');
    });
    TABLE_SORT_STATE.bills.key = 'date';
    TABLE_SORT_STATE.bills.dir = 'desc';
    renderBillsTableDirect(ALL_BILLS);
  } catch (err) {
    console.error('Bills load failed:', err);
  }
}

function filterAndRenderBills() {
  renderBillsTableDirect(ALL_BILLS);
}

function toggleRowActionMenu(btn, event) {
  if (event) event.stopPropagation();
  const dd = btn.closest('.action-dropdown');
  const wasOpen = dd && dd.classList.contains('open');
  document.querySelectorAll('.action-dropdown.open').forEach(el => el.classList.remove('open'));
  if (dd && !wasOpen) dd.classList.add('open');
}

document.addEventListener('click', () => {
  document.querySelectorAll('.action-dropdown.open').forEach(el => el.classList.remove('open'));
});

function renderBillsTableDirect(list) {
  const tbody = $('billsTableBody');
  const footer = $('billsSummaryFooter');
  if (!tbody) return;
  updateSortIcons('thSort_bill_', TABLE_SORT_STATE.bills.key, TABLE_SORT_STATE.bills.dir);

  const searchQ = ($('billsSearchInput') ? $('billsSearchInput').value : '').trim().toLowerCase();
  const payFilter = ($('billsPayFilter') ? $('billsPayFilter').value : 'all');

  let filtered = list || [];
  if (searchQ) {
    filtered = filtered.filter(b => {
      const no = (b.billNo || '').toLowerCase();
      const cn = (b.customer && b.customer.name || '').toLowerCase();
      const cp = (b.customer && b.customer.phone || '').toLowerCase();
      return no.includes(searchQ) || cn.includes(searchQ) || cp.includes(searchQ);
    });
  }
  if (payFilter === 'paid') {
    filtered = filtered.filter(b => (b.balance || 0) <= 0.005);
  } else if (payFilter === 'due') {
    filtered = filtered.filter(b => (b.balance || 0) > 0.005);
  }

  if (!filtered || !filtered.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="center muted-text" style="padding:24px;">No invoices found for the selected filter</td></tr>`;
    if (footer) footer.style.display = 'none';
    return;
  }

  if (footer) {
    const sumSub = filtered.reduce((acc, b) => acc + (b.subtotal || 0), 0);
    const sumTax = filtered.reduce((acc, b) => acc + (b.gstAmt || 0), 0);
    const sumGrand = filtered.reduce((acc, b) => acc + (b.grandTotal || 0), 0);
    footer.style.display = 'flex';
    footer.innerHTML = `
      <div><b>Showing ${filtered.length}</b> ${filtered.length === 1 ? 'invoice' : 'invoices'}</div>
      <div style="display:flex; gap:18px; flex-wrap:wrap;">
        <span>Subtotal: <b>${formatINR(sumSub)}</b></span>
        <span>GST / Tax: <b>${formatINR(sumTax)}</b></span>
        <span style="color:#14532d; font-size:13.5px;">Grand Total: <b>${formatINR(sumGrand)}</b></span>
      </div>
    `;
  }

  tbody.innerHTML = filtered.map(b => {
      let payBadge = b.payMode || 'Cash';
      if (b.payMode === 'Split') {
        const c = b.cashPaid != null ? formatINR(b.cashPaid) : '₹0';
        const u = b.upiPaid != null ? formatINR(b.upiPaid) : '₹0';
        payBadge = `<span class="chip-btn" style="background:#fef3c7; color:#92400e; font-weight:700;" title="Cash: ${c} + UPI: ${u}">⚡ Split (${c} + ${u})</span>`;
      } else if (b.payMode === 'UPI') {
        payBadge = `<span class="chip-btn" style="background:#e0f2fe; color:#0369a1; font-weight:600;">📱 UPI</span>`;
      } else if (b.payMode === 'Cash') {
        payBadge = `<span class="chip-btn" style="background:#f0fdf4; color:#15803d; font-weight:600;">💵 Cash</span>`;
      }
      return `
      <tr>
        <td><b>${b.billNo}</b></td>
        <td>${b.date}</td>
        <td>
          <a href="javascript:void(0)" onclick="openCustomerHistory('${escapeHtml(b.customer.phone || b.customer.name || '')}')" style="font-weight:600; color:#0284c7; text-decoration:underline;" title="Click to view full purchase history">
            ${escapeHtml(b.customer.name || 'Walk-in Customer')}
          </a>
          ${b.customer.phone ? `<div style="font-size:11px; color:#64748b;">📞 ${escapeHtml(b.customer.phone)}</div>` : ''}
        </td>
        <td>${b.gstOn ? '<span class="chip-btn" style="color:#1b5e20;">GST</span>' : '<span class="chip-btn">Cash</span>'}</td>
        <td>${formatINR(b.subtotal)}</td>
        <td>${formatINR(b.gstAmt)}</td>
        <td><b style="font-size:14px;">${formatINR(b.grandTotal)}</b></td>
        <td>${payBadge}</td>
        <td style="white-space:nowrap;">
          <button class="chip-btn" style="color:#059669; font-weight:700;" onclick="openReturnModal('${b.id}')" title="Return products & refund">↩️ Return</button>
          <button class="chip-btn" style="color:#0284c7; font-weight:700;" onclick="editExistingBill('${b.id}')">✏️ Edit</button>
          <div class="action-dropdown">
            <button type="button" class="chip-btn" onclick="toggleRowActionMenu(this, event)">🖨 Print ▾</button>
            <div class="action-dropdown-menu">
              <button type="button" onclick="reprintBill('${b.id}', '80mm')">🧻 80mm Receipt</button>
              <button type="button" onclick="reprintBill('${b.id}', 'a4')">📑 A4 Invoice</button>
            </div>
          </div>
          <div class="action-dropdown">
            <button type="button" class="chip-btn" onclick="toggleRowActionMenu(this, event)">📥 PDF ▾</button>
            <div class="action-dropdown-menu">
              <button type="button" onclick="downloadBillPDF('${b.id}', '80mm')">📥 80mm PDF</button>
              <button type="button" onclick="downloadBillPDF('${b.id}', 'a4')">📥 A4 PDF</button>
            </div>
          </div>
          <button class="chip-btn" style="color:#ef4444;" onclick="cancelBill('${b.id}')">Cancel</button>
        </td>
      </tr>
    `}).join('');
}

let CURRENT_BILLS_VIEW = 'bills';
let ACTIVE_RETURN_BILL = null;
let ACTIVE_RETURN_DATA = null;

function switchBillsView(view) {
  CURRENT_BILLS_VIEW = view;
  const subtabBillsBtn = $('subtabBillsBtn');
  const subtabReturnsBtn = $('subtabReturnsBtn');
  const billsContainer = $('billsTableContainer');
  const returnsContainer = $('returnsTableContainer');
  const exportBar = $('billsExportBar');

  if (view === 'bills') {
    if (subtabBillsBtn) {
      subtabBillsBtn.style.background = '#fff';
      subtabBillsBtn.style.fontWeight = '700';
      subtabBillsBtn.style.color = '#0f172a';
    }
    if (subtabReturnsBtn) {
      subtabReturnsBtn.style.background = 'transparent';
      subtabReturnsBtn.style.fontWeight = '600';
      subtabReturnsBtn.style.color = '#475569';
    }
    if (billsContainer) billsContainer.style.display = 'block';
    if (returnsContainer) returnsContainer.style.display = 'none';
    if (exportBar) exportBar.style.display = 'flex';
    loadBills();
  } else {
    if (subtabBillsBtn) {
      subtabBillsBtn.style.background = 'transparent';
      subtabBillsBtn.style.fontWeight = '600';
      subtabBillsBtn.style.color = '#475569';
    }
    if (subtabReturnsBtn) {
      subtabReturnsBtn.style.background = '#fff';
      subtabReturnsBtn.style.fontWeight = '700';
      subtabReturnsBtn.style.color = '#059669';
    }
    if (billsContainer) billsContainer.style.display = 'none';
    if (returnsContainer) returnsContainer.style.display = 'block';
    if (exportBar) exportBar.style.display = 'none';
    loadReturns();
  }
}

function refreshBillsTab() {
  if (CURRENT_BILLS_VIEW === 'returns') {
    loadReturns();
  } else {
    loadBills();
  }
}

async function loadReturns() {
  if (!IS_MASTER_MODE) return;
  try {
    const from = $('filterFrom').value;
    const to = $('filterTo').value;
    const q = [];
    if (from) q.push(`from=${from}`);
    if (to) q.push(`to=${to}`);

    RETURNS_DATA = (await api('GET', '/api/returns' + (q.length ? '?' + q.join('&') : ''))) || [];
    // Default order by date DESC
    RETURNS_DATA.sort((a, b) => {
      const dComp = (b.date || '').localeCompare(a.date || '');
      if (dComp !== 0) return dComp;
      return (b.createdAt || '').localeCompare(a.createdAt || '');
    });
    TABLE_SORT_STATE.returns.key = 'date';
    TABLE_SORT_STATE.returns.dir = 'desc';
    renderReturnsTableDirect(RETURNS_DATA);
  } catch (err) {
    console.error('Returns load failed:', err);
  }
}

function renderReturnsTableDirect(list) {
  const tbody = $('returnsTableBody');
  if (!tbody) return;
  updateSortIcons('thSort_ret_', TABLE_SORT_STATE.returns.key, TABLE_SORT_STATE.returns.dir);

  if (!list || !list.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="center muted-text" style="padding:24px;">No returns or credit notes found for the selected period</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(r => {
      let modeBadge = `<span class="chip-btn" style="background:#f0fdf4; color:#15803d; font-weight:700;">💵 ${r.refundMode}</span>`;
      if (r.refundMode === 'UPI') {
        modeBadge = `<span class="chip-btn" style="background:#e0f2fe; color:#0369a1; font-weight:700;">📱 UPI</span>`;
      } else if (r.refundMode === 'Credit') {
        modeBadge = `<span class="chip-btn" style="background:#fef3c7; color:#92400e; font-weight:700;">💳 Store Credit</span>`;
      }

      const itemsDesc = (r.items || []).map(it => `${it.qty}x ${it.nameEn || it.nameTa} (${it.condition || 'restock'})`).join(', ');

      return `
      <tr>
        <td><b>${r.returnNo}</b></td>
        <td>${r.date}</td>
        <td><a href="javascript:void(0)" onclick="openReturnBillDetail('${r.billId}')" style="font-weight:600; color:#0f766e; text-decoration:underline;">${r.billNo}</a></td>
        <td>
          <a href="javascript:void(0)" onclick="openCustomerHistory('${escapeHtml(r.customer.phone || r.customer.name || '')}')" style="font-weight:600; color:#0284c7; text-decoration:underline;">
            ${escapeHtml(r.customer.name || 'Walk-in Customer')}
          </a>
          ${r.customer.phone ? `<div style="font-size:11px; color:#64748b;">📞 ${escapeHtml(r.customer.phone)}</div>` : ''}
        </td>
        <td style="max-width:240px; font-size:12px; color:#334155;" title="${escapeHtml(itemsDesc)}">
          <div style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(itemsDesc)}</div>
          ${r.reason ? `<div style="font-size:11px; color:#94a3b8; font-style:italic;">"${escapeHtml(r.reason)}"</div>` : ''}
        </td>
        <td>${r.gstAmt > 0 ? formatINR(r.gstAmt) : '-'}</td>
        <td><b style="font-size:14px; color:#dc2626;">- ${formatINR(r.refundTotal)}</b></td>
        <td>${modeBadge}</td>
        <td>
          <button class="chip-btn" onclick="printReturn('${r.id}', '80mm')">🧻 80mm</button>
          <button class="chip-btn" onclick="printReturn('${r.id}', 'a4')">📑 A4</button>
        </td>
      </tr>
      `;
    }).join('');
}

async function openReturnBillDetail(billId) {
  try {
    const bill = await api('GET', `/api/bills/${billId}`);
    if (bill && bill.id) {
      reprintBill(bill.id, '80mm');
    }
  } catch (e) {
    console.error(e);
  }
}

async function openReturnModal(billId) {
  try {
    const bill = await api('GET', `/api/bills/${billId}`);
    if (!bill || !bill.items || !bill.items.length) {
      alert('Could not retrieve bill line items.');
      return;
    }

    // Check already returned quantities for this bill
    const returnCheck = await api('GET', `/api/bills/${billId}/returns`);
    const returnedMap = (returnCheck && returnCheck.returned) ? returnCheck.returned : {};

    ACTIVE_RETURN_BILL = bill;
    ACTIVE_RETURN_DATA = returnedMap;

    $('retCustName').textContent = bill.customer.name || 'Walk-in Customer';
    $('retCustPhone').textContent = bill.customer.phone ? `📞 ${bill.customer.phone}` : '📞 None';
    $('retBillNo').textContent = bill.billNo;
    $('retBillDate').textContent = `Date: ${bill.date}`;
    $('retBillGrandTotal').textContent = formatINR(bill.grandTotal);
    $('retBillTaxType').textContent = `Type: ${bill.gstOn ? 'GST Tax Invoice' : 'Retail Cash Bill'}`;
    $('returnModalBillBadge').textContent = bill.billNo;
    $('retReason').value = '';
    $('retRefundMode').value = 'Cash';

    // Populate line items table
    const tbody = $('returnItemsTableBody');
    let hasReturnable = false;

    tbody.innerHTML = bill.items.map((it, idx) => {
      const alreadyRet = returnedMap[it.productId] || 0;
      const remaining = Math.max(0, it.qty - alreadyRet);
      if (remaining > 0) hasReturnable = true;

      const disabledAttr = remaining <= 0 ? 'disabled' : '';
      const rowStyle = remaining <= 0 ? 'opacity:0.5; background:#f8fafc;' : '';

      return `
      <tr style="${rowStyle}">
        <td style="text-align:center;">
          <input type="checkbox" class="ret-item-check" data-idx="${idx}" ${disabledAttr} onchange="onReturnItemCheckChange(${idx})">
        </td>
        <td>
          <b>${escapeHtml(it.nameEn)}</b>
          ${it.nameTa ? `<div style="font-size:11px; color:#64748b;">${escapeHtml(it.nameTa)}</div>` : ''}
          ${it.hsn ? `<div style="font-size:10px; color:#94a3b8;">HSN: ${it.hsn}</div>` : ''}
        </td>
        <td style="text-align:center;">${it.qty}</td>
        <td style="text-align:center; font-weight:700; color:${remaining > 0 ? '#0f766e' : '#94a3b8'};">
          ${remaining}
          ${alreadyRet > 0 ? `<div style="font-size:10px; color:#dc2626;">(${alreadyRet} ret'd)</div>` : ''}
        </td>
        <td style="text-align:center;">
          <input type="number" id="retQty_${idx}" min="0.1" max="${remaining}" step="any" value="${remaining}" 
            ${disabledAttr} style="width:70px; padding:4px 6px; text-align:center; border:1px solid #cbd5e1; border-radius:4px;"
            oninput="recalcReturnTotals()" onchange="recalcReturnTotals()">
        </td>
        <td style="text-align:right;">${formatINR(it.price)}</td>
        <td style="text-align:center;">
          <select id="retCond_${idx}" ${disabledAttr} style="font-size:12px; padding:4px 6px; border:1px solid #cbd5e1; border-radius:4px;">
            <option value="restock">Restock (Sellable)</option>
            <option value="damaged">Damaged / Leakage</option>
          </select>
        </td>
        <td style="text-align:right; font-weight:700; color:#0f766e;" id="retLineAmt_${idx}">
          ₹0.00
        </td>
      </tr>
      `;
    }).join('');

    $('retSelectAll').checked = false;
    $('retSelectAll').disabled = !hasReturnable;
    recalcReturnTotals();

    $('returnModal').classList.add('active');
  } catch (err) {
    console.error('Failed to open return modal:', err);
    alert('Error loading bill: ' + err.message);
  }
}

function closeReturnModal() {
  $('returnModal').classList.remove('active');
  ACTIVE_RETURN_BILL = null;
  ACTIVE_RETURN_DATA = null;
}

function toggleSelectAllReturns(checked) {
  const checks = document.querySelectorAll('.ret-item-check:not(:disabled)');
  checks.forEach(chk => {
    chk.checked = checked;
  });
  recalcReturnTotals();
}

function onReturnItemCheckChange(idx) {
  recalcReturnTotals();
}

function recalcReturnTotals() {
  if (!ACTIVE_RETURN_BILL) return;
  const items = ACTIVE_RETURN_BILL.items;
  let totalRefund = 0;

  items.forEach((it, idx) => {
    const chk = document.querySelector(`.ret-item-check[data-idx="${idx}"]`);
    const qtyInput = $(`retQty_${idx}`);
    const lineAmtCell = $(`retLineAmt_${idx}`);

    if (chk && chk.checked && qtyInput) {
      const q = parseFloat(qtyInput.value) || 0;
      const lineAmt = Math.round(q * it.price * 100) / 100;
      totalRefund += lineAmt;
      if (lineAmtCell) lineAmtCell.textContent = formatINR(lineAmt);
    } else {
      if (lineAmtCell) lineAmtCell.textContent = '₹0.00';
    }
  });

  totalRefund = Math.round(totalRefund * 100) / 100;
  $('retCalculatedRefund').textContent = formatINR(totalRefund);
  return totalRefund;
}

async function submitReturnProcess() {
  if (!ACTIVE_RETURN_BILL) return;
  const bill = ACTIVE_RETURN_BILL;
  const items = bill.items;

  const returnPayloadItems = [];

  items.forEach((it, idx) => {
    const chk = document.querySelector(`.ret-item-check[data-idx="${idx}"]`);
    const qtyInput = $(`retQty_${idx}`);
    const condSelect = $(`retCond_${idx}`);

    if (chk && chk.checked && qtyInput) {
      const q = parseFloat(qtyInput.value) || 0;
      if (q > 0) {
        returnPayloadItems.push({
          productId: it.productId,
          qty: q,
          condition: condSelect ? condSelect.value : 'restock'
        });
      }
    }
  });

  if (!returnPayloadItems.length) {
    alert('Please select at least one item and enter a return quantity.');
    return;
  }

  const refundMode = $('retRefundMode').value;
  const reason = $('retReason').value;

  const confirmMsg = `Process return for ${returnPayloadItems.length} item(s) on Bill ${bill.billNo}?\n` +
    `Refund Mode: ${refundMode}\nTotal Refund: ${$('retCalculatedRefund').textContent}`;

  if (!confirm(confirmMsg)) return;

  const btn = $('btnSubmitReturn');
  btn.disabled = true;
  btn.textContent = 'Processing...';

  try {
    const res = await api('POST', '/api/returns', {
      billId: bill.id,
      refundMode: refundMode,
      reason: reason,
      items: returnPayloadItems
    });

    closeReturnModal();
    showToast(`✅ Return ${res.returnNo} created successfully! Refund: ${formatINR(res.refundTotal)}`, 'success');

    // Prompt to print Credit Note / Return Receipt
    if (confirm(`Return ${res.returnNo} completed!\nDo you want to print the Return Slip / Credit Note now?`)) {
      printReturn(res.id, '80mm');
    }

    // Refresh views
    if (CURRENT_BILLS_VIEW === 'returns') {
      loadReturns();
    } else {
      loadBills();
    }
  } catch (err) {
    console.error('Return creation error:', err);
    alert('Failed to process return: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '↩️ Confirm & Issue Refund';
  }
}

async function printReturn(returnId, format) {
  try {
    const ret = await api('GET', `/api/returns/${returnId}`);
    if (!ret) {
      alert('Could not load return details for printing.');
      return;
    }
    const settings = await api('GET', '/api/settings');
    if (format === 'a4') {
      PrintEngine.printReturnA4(ret, settings);
    } else {
      PrintEngine.printReturn80mm(ret, settings);
    }
  } catch (err) {
    console.error('Print return failed:', err);
    alert('Failed to print return: ' + err.message);
  }
}

async function editExistingBill(id) {
  try {
    const bill = await api('GET', `/api/bills/${id}`);
    if (!bill || !bill.items) {
      alert('Could not load bill details for editing.');
      return;
    }

    // Check if tab for this bill is already open
    const existingTabIndex = BILL_TABS.findIndex(t => t.editingBillId === id);
    if (existingTabIndex !== -1) {
      switchBillTab(existingTabIndex);
      switchTab('pos');
      return;
    }

    // Open new tab for editing
    saveCurrentBillTabForm();
    const newBillTab = {
      id: Date.now(),
      title: `Edit: ${bill.billNo}`,
      editingBillId: bill.id,
      editingBillNo: bill.billNo,
      cart: bill.items.map(it => ({
        productId: it.productId,
        nameEn: it.nameEn,
        nameTa: it.nameTa,
        hsn: it.hsn,
        barcode: it.barcode,
        price: it.price,
        gstPct: it.gstPct,
        qty: it.qty
      })),
      customer: {
        name: bill.customer.name || '',
        phone: bill.customer.phone || '',
        gstin: bill.customer.gstin || '',
        address: bill.customer.address || '',
        state: bill.customer.state || 'Tamil Nadu'
      },
      gstOn: bill.gstOn !== false,
      discount: bill.discount || 0,
      paid: bill.paid || '',
      payMode: bill.payMode || 'Cash',
      splitCash: (bill.cashPaid != null && bill.cashPaid > 0) ? bill.cashPaid : '',
      splitUPI: (bill.upiPaid != null && bill.upiPaid > 0) ? bill.upiPaid : '',
      date: bill.date || ''
    };

    BILL_TABS.push(newBillTab);
    ACTIVE_BILL_INDEX = BILL_TABS.length - 1;
    CART = BILL_TABS[ACTIVE_BILL_INDEX].cart;

    loadActiveBillTabForm();
    if (bill.date && $('billDate')) {
      $('billDate').value = bill.date;
    }
    renderBillTabs();
    renderCart();

    switchTab('pos');
  } catch (err) {
    showToast('Failed to load bill for editing: ' + err.message, 'danger', 4000);
  }
}

async function reprintBill(id, format) {
  try {
    const bill = await api('GET', `/api/bills/${id}`);
    if (IS_MASTER_MODE) {
      if (SETTINGS.printerInterface === 'browser') {
        PrintEngine.print(bill, format, SETTINGS);
      } else {
        await printBillDirect(bill, format);
      }
    } else {
      await api('POST', '/api/print-queue', {
        billId: bill.id,
        bill: bill,
        format: format || (SETTINGS && SETTINGS.defaultPrinter) || '80mm'
      });
      showToast(`✅ Bill ${bill.billNo} sent to Master Print Queue!`, 'success', 4000);
    }
  } catch (err) {
    showToast('Failed to fetch bill for printing: ' + err.message, 'danger', 4000);
  }
}

async function reprintLastBill(format) {
  if (!LAST_BILL) {
    if (ALL_BILLS && ALL_BILLS.length > 0) {
      LAST_BILL = ALL_BILLS[0];
    } else {
      try {
        const recent = await api('GET', '/api/bills?limit=1');
        if (recent && recent.length > 0) {
          LAST_BILL = recent[0];
        }
      } catch (e) {}
    }
  }
  if (!LAST_BILL) {
    showToast('No recent bill to reprint.', 'warning', 3000);
    return;
  }
  reprintBill(LAST_BILL.id, format || 'default');
}

async function downloadBillPDF(id, format) {
  try {
    const bill = await api('GET', `/api/bills/${id}`);
    PDFEngine.saveBillPDF(bill, format || 'a4', SETTINGS);
  } catch (err) {
    showToast('Failed to generate PDF: ' + err.message, 'danger', 4000);
  }
}

async function cancelBill(id) {
  const pin = prompt('🔐 Master PIN Required\nPlease enter Master PIN to cancel/delete this bill:');
  if (pin === null) return; // User pressed Cancel

  const enteredPin = pin.trim();
  if (!enteredPin) {
    alert('❌ Master PIN cannot be empty. Deletion aborted.');
    return;
  }

  if (!confirm('⚠️ Are you sure you want to cancel this bill? Stock will be automatically restored to inventory.')) {
    return;
  }

  try {
    const res = await fetch(`/api/bills/${id}/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': enteredPin
      },
      body: JSON.stringify({ pin: enteredPin })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    alert('✅ Bill cancelled and stock restored to inventory.');
    loadBills();
    loadDashboard();
    PRODUCTS = await api('GET', '/api/products');
    renderProductsGrid();
  } catch (err) {
    alert('Cancel failed: ' + err.message);
  }
}

// Exports
function exportSalesExcel() {
  ExportEngine.exportSalesToExcel(ALL_BILLS);
}

function exportSalesCSV() {
  ExportEngine.downloadCSV(ALL_BILLS);
}

function exportSalesPDF() {
  PDFEngine.saveSalesSummaryPDF(ALL_BILLS, SETTINGS);
}

// --------------------------------------------------------------------------
// 10. GSTR-1 Tax Reports
// --------------------------------------------------------------------------
let GSTR1_DATA = null;

async function loadGSTR1Report() {
  if (!IS_MASTER_MODE) return;
  try {
    let from = $('filterFrom') ? $('filterFrom').value : '';
    let to = $('filterTo') ? $('filterTo').value : '';

    const monthPicker = $('reportMonthPicker');
    if (monthPicker && monthPicker.value) {
      const ym = monthPicker.value;
      from = `${ym}-01`;
      const parts = ym.split('-');
      const y = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10);
      const lastDay = new Date(y, m, 0).getDate();
      to = `${ym}-${lastDay < 10 ? '0' + lastDay : lastDay}`;
    }

    const q = [];
    if (from) q.push(`from=${from}`);
    if (to) q.push(`to=${to}`);

    const [gstrData, billsList] = await Promise.all([
      api('GET', '/api/reports/gstr1' + (q.length ? '?' + q.join('&') : '')),
      api('GET', '/api/bills' + (q.length ? '?' + q.join('&') : ''))
    ]);
    GSTR1_DATA = gstrData;
    
    // Cards
    $('gstr1Cards').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-body">
          <div class="kpi-title">Total Taxable Value</div>
          <div class="kpi-value">${formatINR(GSTR1_DATA.totalTaxable)}</div>
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-body">
          <div class="kpi-title">Total GST Collected</div>
          <div class="kpi-value">${formatINR(GSTR1_DATA.totalTax)}</div>
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-body">
          <div class="kpi-title">Total Gross Turnover</div>
          <div class="kpi-value">${formatINR(GSTR1_DATA.grandTotal)}</div>
        </div>
      </div>
    `;

    // Item Category Summary Table
    if ($('itemCategorySummaryBody')) {
      GSTR1_CURRENT_BILLS = billsList || [];
      const periodSelect = $('gstrCatFilterPeriod');
      const period = periodSelect ? periodSelect.value : 'selected_month';
      await applyGstrCategoryFilter(period);
    }

    // B2B Table
    $('gstr1B2BBody').innerHTML = (GSTR1_DATA.b2b || []).length ? GSTR1_DATA.b2b.map(r => `
      <tr>
        <td><code>${r.customerGstin}</code></td>
        <td><b>${r.customerName}</b></td>
        <td>${r.invoiceNo}</td>
        <td>${r.date}</td>
        <td>${formatINR(r.taxableValue)}</td>
        <td>${formatINR(r.cgst)}</td>
        <td>${formatINR(r.sgst)}</td>
        <td><b>${formatINR(r.invoiceValue)}</b></td>
      </tr>
    `).join('') : '<tr><td colspan="8" style="text-align:center; color:#64748b; padding:20px;">No B2B Invoices with customer GSTIN in this period.</td></tr>';

    // HSN Table
    $('gstr1HSNBody').innerHTML = (GSTR1_DATA.hsnSummary || []).map(r => `
      <tr>
        <td><b>${r.hsn}</b></td>
        <td>${r.description}</td>
        <td>${r.qty}</td>
        <td>${formatINR(r.totalValue)}</td>
        <td>${formatINR(r.taxableValue)}</td>
        <td>${formatINR(r.cgst)}</td>
        <td>${formatINR(r.sgst)}</td>
      </tr>
    `).join('');

  } catch (err) {
    console.error('GSTR1 report failed:', err);
  }
}

function exportGSTR1Excel() {
  if (!GSTR1_DATA) {
    alert('Please load GSTR-1 data first.');
    return;
  }
  ExportEngine.exportGSTR1ToExcel(GSTR1_DATA);
}

async function exportMonthlyPnLExcel() {
  const monthInput = $('reportMonthPicker');
  const monthStr = (monthInput && monthInput.value) ? monthInput.value : new Date().toISOString().slice(0, 7);

  try {
    showToast('📊 Generating Monthly Income & Expense Report...', 'info', 2000);
    const [bills, purchases, expenses] = await Promise.all([
      api('GET', '/api/bills'),
      api('GET', '/api/purchases'),
      api('GET', '/api/expenses')
    ]);

    const monthlyBills = (bills || []).filter(b => b.date && b.date.startsWith(monthStr));
    const monthlyPurchases = (purchases || []).filter(p => p.date && p.date.startsWith(monthStr));
    const monthlyExpenses = (expenses || []).filter(e => e.date && e.date.startsWith(monthStr));

    if (!monthlyBills.length && !monthlyPurchases.length && !monthlyExpenses.length) {
      showToast(`No transactions found for ${monthStr}. Generating blank register...`, 'warning', 3000);
    }

    ExportEngine.exportMonthlyPnLToExcel(monthStr, monthlyBills, monthlyPurchases, monthlyExpenses, SETTINGS);
    showToast(`✅ Exported Monthly P&L for ${monthStr}`, 'success', 3000);
  } catch (err) {
    console.error('Failed to export Monthly P&L:', err);
    showToast('❌ Export failed: ' + err.message, 'danger', 4000);
  }
}

// --------------------------------------------------------------------------
// GSTR-1 Timeline Category Filtering
// --------------------------------------------------------------------------
let GSTR1_CURRENT_BILLS = [];
let GSTR1_LIFETIME_BILLS_CACHE = null;

async function onGstrCategoryPeriodChange(val) {
  await applyGstrCategoryFilter(val);
}

async function applyGstrCategoryFilter(period) {
  if (!$('itemCategorySummaryBody')) return;
  const p = period || ($('gstrCatFilterPeriod') ? $('gstrCatFilterPeriod').value : 'selected_month');

  let billsToUse = GSTR1_CURRENT_BILLS;
  if (p === 'all' || p === 'last_month' || p === 'last_3_months' || p === 'fy') {
    if (!GSTR1_LIFETIME_BILLS_CACHE) {
      GSTR1_LIFETIME_BILLS_CACHE = (await api('GET', '/api/bills')) || [];
    }
    billsToUse = filterBillsByTimeline(GSTR1_LIFETIME_BILLS_CACHE, p);
  }

  const summary = ExportEngine.computeCategorySummary(billsToUse);
  $('itemCategorySummaryBody').innerHTML = renderCategoryAndItemRows(summary, p === 'selected_month' ? 'Selected Month' : p);
}

window.onGstrCategoryPeriodChange = onGstrCategoryPeriodChange;
window.applyGstrCategoryFilter = applyGstrCategoryFilter;

// --------------------------------------------------------------------------
// 11. Settings & Multi-Device Wi-Fi Setup
// --------------------------------------------------------------------------
function applySettingsToUI() {
  const isGstDefault = SETTINGS && SETTINGS.gstDefaultOn === true;

  // 1. Update POS Counter GST toggle state
  if ($('gstToggle')) {
    $('gstToggle').checked = isGstDefault;
    toggleGSTMode();
  }

  // 2. Synchronize all empty bill tabs with default GST mode
  if (BILL_TABS && BILL_TABS.length) {
    BILL_TABS.forEach(tab => {
      if (!tab.cart || tab.cart.length === 0) {
        tab.gstOn = isGstDefault;
      }
    });
    if (BILL_TABS[ACTIVE_BILL_INDEX] && (!BILL_TABS[ACTIVE_BILL_INDEX].cart || BILL_TABS[ACTIVE_BILL_INDEX].cart.length === 0)) {
      BILL_TABS[ACTIVE_BILL_INDEX].gstOn = isGstDefault;
    }
  }

  // 3. Update brand titles in header
  const brandTamil = document.querySelector('.brand-tamil');
  if (brandTamil && SETTINGS.brandEn) {
    const isTaMoji = !SETTINGS.brandTa || SETTINGS.brandTa.includes('?') || SETTINGS.brandTa.includes('à®') || SETTINGS.brandTa.includes('à¯') || /[\u0080-\u00ff]/.test(SETTINGS.brandTa);
    const ta = isTaMoji ? '' : SETTINGS.brandTa.trim();
    brandTamil.innerHTML = ta ? `${ta} <span class="brand-en">${SETTINGS.brandEn}</span>` : `<span class="brand-en">${SETTINGS.brandEn}</span>`;
  }
  const brandSub = document.querySelector('.brand-sub');
  if (brandSub && SETTINGS.companyName) {
    brandSub.textContent = SETTINGS.tagline ? `${SETTINGS.companyName} • ${SETTINGS.tagline}` : SETTINGS.companyName;
  }
  const hdrLogo = $('headerBrandLogo');
  if (hdrLogo && SETTINGS && SETTINGS.logoPrimary) {
    hdrLogo.src = SETTINGS.logoPrimary;
  }
}

function sanitizeTamilBrand(val) {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed || trimmed.includes('?') || trimmed.includes('à®') || trimmed.includes('à¯') || /[\u0080-\u00ff]/.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function sanitizeTamilFooter(val) {
  if (!val || typeof val !== 'string') return 'நன்றி! மீண்டும் வருக!';
  const trimmed = val.trim();
  if (!trimmed || trimmed.includes('?') || trimmed.includes('à®') || trimmed.includes('à¯') || /[\u0080-\u00ff]/.test(trimmed)) {
    return 'நன்றி! மீண்டும் வருக!';
  }
  return trimmed;
}

function populateSettingsForm() {
  const s = SETTINGS || {};
  $('setCompany').value = s.companyName || '';
  $('setBrandEn').value = s.brandEn || '';
  $('setBrandTa').value = sanitizeTamilBrand(s.brandTa);
  $('setTagline').value = s.tagline || '';
  $('setAddr').value = s.address || '';
  $('setPhone').value = s.phone || '';
  $('setFssai').value = s.fssai || '';
  $('setGstin').value = s.gstin || '';
  if ($('setEmail')) $('setEmail').value = s.email || '';
  $('setPrefix').value = s.billPrefix || 'FPO';
  $('setFY').value = s.financialYear || '2026-27';
  $('setFooterEn').value = s.footerNoteEn || '';
  $('setFooterTa').value = sanitizeTamilFooter(s.footerNoteTa);
  if ($('setBankHolder')) $('setBankHolder').value = s.bankHolderName || '';
  if ($('setBankName')) $('setBankName').value = s.bankName || '';
  if ($('setBankAcc')) $('setBankAcc').value = s.bankAccountNo || '';
  if ($('setBankIfsc')) $('setBankIfsc').value = s.bankIfsc || '';
  if ($('setBankBranch')) $('setBankBranch').value = s.bankBranch || '';
  if ($('setUpiId')) $('setUpiId').value = s.upiId || '';
  if ($('setSecondaryBackupDir')) $('setSecondaryBackupDir').value = s.secondaryBackupDir || '';
  $('setDefaultGSTMode').value = (s.gstDefaultOn === true) ? 'true' : 'false';
  if ($('setMasterPin')) $('setMasterPin').value = s.masterPin || '1234';
  loadBackupStatus();

  // Hardware Printer Configuration (Direct Silent Hardware Printing)
  if ($('setPrinterInterface')) $('setPrinterInterface').value = s.printerInterface || 'browser';
  if ($('setPrinterTarget')) $('setPrinterTarget').value = s.printerTarget || '';
  if ($('setPrinterIP')) $('setPrinterIP').value = (s.printerInterface === 'network' ? s.printerTarget : '') || '';
  if ($('setPrinterPort')) $('setPrinterPort').value = s.printerPort || 9100;
  let pType = s.printerType;
  const tName = (s.printerTarget || '').toLowerCase();
  if (!pType || (pType === 'thermal' && (tName.includes('smart tank') || tName.includes('laser') || tName.includes('deskjet') || tName.includes('ink tank') || tName.includes('ecotank') || tName.includes('pixma') || tName.includes('brother')))) {
    if (tName.includes('smart tank') || tName.includes('laser') || tName.includes('deskjet') || tName.includes('ink tank') || tName.includes('ecotank') || tName.includes('pixma') || tName.includes('brother')) {
      pType = 'document';
    } else if (!pType) {
      pType = 'thermal';
    }
  }
  if ($('setPrinterType')) $('setPrinterType').value = pType;
  onPrinterTypeChange();
  const effectivePaper = s.paperSize || s.defaultPrinter || (pType === 'document' ? 'a4' : '80mm');
  if ($('setPaperSize')) $('setPaperSize').value = effectivePaper;
  if ($('setDefaultPrinter')) $('setDefaultPrinter').value = effectivePaper;
  if ($('setOrientation')) $('setOrientation').value = s.orientation || 'portrait';
  if ($('setColorMode')) $('setColorMode').value = s.colorMode || 'color';
  if ($('setPrintCopies')) $('setPrintCopies').value = s.printCopies || 1;
  if ($('setAutoCut')) $('setAutoCut').checked = (s.autoCut !== false);
  if ($('setCashDrawer')) $('setCashDrawer').checked = (s.cashDrawer === true);
  if ($('setAutoPrintMobile')) $('setAutoPrintMobile').checked = (s.autoPrintMobile !== false);

  // Secondary Multi-Printer Configuration (Dispatch / Packaging)
  if ($('setSecPrinterEnabled')) $('setSecPrinterEnabled').checked = (s.secPrinterEnabled === true);
  if ($('setSecPrinterInterface')) $('setSecPrinterInterface').value = s.secPrinterInterface || 'spooler';
  if ($('setSecPrinterTarget')) $('setSecPrinterTarget').value = s.secPrinterTarget || '';
  if ($('setSecPrinterIP')) $('setSecPrinterIP').value = (s.secPrinterInterface === 'network' ? s.secPrinterTarget : '') || '';

  // Store Branding Logos
  const primaryLogo = (s && s.logoPrimary) || '';
  const secondaryLogo = (s && s.logoSecondary) || '';
  if ($('previewLogoPrimary')) {
    if (primaryLogo) {
      $('previewLogoPrimary').src = primaryLogo;
      $('previewLogoPrimary').style.display = 'block';
    } else {
      $('previewLogoPrimary').src = '/assets/logo.png';
      $('previewLogoPrimary').style.display = 'block';
    }
  }
  if ($('previewLogoSecondary')) {
    if (secondaryLogo) {
      $('previewLogoSecondary').src = secondaryLogo;
      $('previewLogoSecondary').style.display = 'block';
    } else {
      $('previewLogoSecondary').src = '';
      $('previewLogoSecondary').style.display = 'none';
    }
  }
  const authSign = (s && s.authorisedSign) || '';
  if ($('previewAuthSign')) {
    if (authSign) {
      $('previewAuthSign').src = authSign;
      $('previewAuthSign').style.display = 'block';
    } else {
      $('previewAuthSign').src = '';
      $('previewAuthSign').style.display = 'none';
    }
  }

  togglePrinterInterfaceUI();
  toggleSecPrinterUI();
  if ($('setShowBankDetails')) $('setShowBankDetails').checked = (s.showBankDetails !== false);
  if ($('setShowUpiQr')) $('setShowUpiQr').checked = (s.showUpiQr !== false);
  loadAutoStartupStatus();
}

// --------------------------------------------------------------------------
// Windows System & Auto-Startup Handlers
// --------------------------------------------------------------------------

async function loadAutoStartupStatus() {
  if (!$('setAutoStartup')) return;
  try {
    const res = await api('GET', '/api/autostart');
    const toggle = $('setAutoStartup');
    const label = $('autoStartToggleLabel');
    const statusText = $('autoStartStatusText');

    if (toggle) toggle.checked = !!res.enabled;
    if (label) label.textContent = res.enabled ? 'Enabled' : 'Disabled';
    if (statusText) {
      if (res.enabled) {
        statusText.innerHTML = `<span style="color:#15803d; font-weight:600;">● ${res.statusText || 'Active on Windows Boot'}</span>`;
      } else {
        statusText.innerHTML = `<span style="color:#64748b;">○ Inactive (Manual Launch Only)</span>`;
      }
    }
  } catch (err) {
    console.warn('AutoStart query error:', err);
    if ($('autoStartStatusText')) {
      $('autoStartStatusText').textContent = 'Status: Available on Windows host';
    }
  }
}

async function toggleAutoStartupSetting() {
  const toggle = $('setAutoStartup');
  if (!toggle) return;
  const enabled = toggle.checked;

  try {
    const res = await api('POST', '/api/autostart', { enabled, mode: 'headless' });
    if ($('autoStartToggleLabel')) {
      $('autoStartToggleLabel').textContent = res.enabled ? 'Enabled' : 'Disabled';
    }
    if ($('autoStartStatusText')) {
      if (res.enabled) {
        $('autoStartStatusText').innerHTML = `<span style="color:#15803d; font-weight:600;">● ${res.statusText}</span>`;
      } else {
        $('autoStartStatusText').innerHTML = `<span style="color:#64748b;">○ Inactive (Manual Launch Only)</span>`;
      }
    }

    if (res.enabled) {
      showToast('🚀 Windows Auto-Startup Activated! (Runs silently in background on boot)', 'success', 4000);
    } else {
      showToast('Windows Auto-Startup disabled.', 'info', 3000);
    }
  } catch (err) {
    toggle.checked = !enabled; // Revert switch on failure
    showToast('❌ Failed to update Auto-Startup: ' + err.message, 'danger', 4000);
  }
}

function generateRandomPin() {
  const pin = Math.floor(1000 + Math.random() * 9000).toString();
  if ($('setMasterPin')) {
    $('setMasterPin').value = pin;
    showToast(`🎲 Generated new PIN: ${pin}. Click Save to apply.`, 'info', 4000);
  }
}

// Store Logo Upload & Reset Handlers (with automatic client-side resize/compression <= 300x300)
function resizeLogoDataUrl(file, maxDim = 300) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => resolve(e.target.result); // fallback to raw dataUrl (e.g. SVG)
      img.onload = () => {
        let w = img.width || maxDim;
        let h = img.height || maxDim;
        if (w > maxDim || h > maxDim) {
          const scale = Math.min(maxDim / w, maxDim / h);
          w = Math.max(1, Math.round(w * scale));
          h = Math.max(1, Math.round(h * scale));
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const isJpeg = file.type === 'image/jpeg' || file.type === 'image/jpg';
        resolve(isJpeg ? canvas.toDataURL('image/jpeg', 0.85) : canvas.toDataURL('image/png'));
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

async function handleLogoUpload(input, type) {
  if (!input.files || !input.files[0]) return;
  const file = input.files[0];
  if (!file.type.startsWith('image/')) {
    showToast('⚠️ Please select a valid image file (PNG, JPG, WebP, SVG)', 'warning', 3500);
    return;
  }
  if (file.size > 5 * 1024 * 1024) {
    showToast('⚠️ Image size exceeds 5MB. Please select a smaller logo.', 'warning', 3500);
    return;
  }

  try {
    const dataUrl = await resizeLogoDataUrl(file, 300);
    if (type === 'primary') {
      if ($('previewLogoPrimary')) {
        $('previewLogoPrimary').src = dataUrl;
        $('previewLogoPrimary').style.display = 'block';
      }
      SETTINGS.logoPrimary = dataUrl;
      showToast('✅ Primary logo resized & ready! Click Save Business Profile to apply.', 'success', 3000);
    } else if (type === 'secondary') {
      if ($('previewLogoSecondary')) {
        $('previewLogoSecondary').src = dataUrl;
        $('previewLogoSecondary').style.display = 'block';
      }
      SETTINGS.logoSecondary = dataUrl;
      showToast('✅ Secondary logo resized & ready! Click Save Business Profile to apply.', 'success', 3000);
    } else if (type === 'sign') {
      if ($('previewAuthSign')) {
        $('previewAuthSign').src = dataUrl;
        $('previewAuthSign').style.display = 'block';
      }
      SETTINGS.authorisedSign = dataUrl;
      showToast('✅ Authorised signature ready! Click Save Business Profile to apply.', 'success', 3000);
    }
  } catch (err) {
    showToast('❌ Could not process logo image: ' + err.message, 'danger', 3500);
  }
}

function resetLogo(type) {
  if (type === 'primary') {
    SETTINGS.logoPrimary = '';
    if ($('previewLogoPrimary')) {
      $('previewLogoPrimary').src = '/assets/logo.png';
      $('previewLogoPrimary').style.display = 'block';
    }
    showToast('Primary logo cleared. Click Save to apply.', 'info', 3000);
  } else if (type === 'secondary') {
    SETTINGS.logoSecondary = '';
    if ($('previewLogoSecondary')) {
      $('previewLogoSecondary').src = '';
      $('previewLogoSecondary').style.display = 'none';
    }
    showToast('Secondary brand logo removed (Single Logo mode). Click Save to apply.', 'info', 3000);
  } else if (type === 'sign') {
    SETTINGS.authorisedSign = '';
    if ($('previewAuthSign')) {
      $('previewAuthSign').src = '';
      $('previewAuthSign').style.display = 'none';
    }
    showToast('Authorised signature removed. Click Save to apply.', 'info', 3000);
  }
}

async function saveSettingsForm() {
  const masterPin = ($('setMasterPin') ? $('setMasterPin').value.trim() : '') || (SETTINGS.masterPin || '1234');
  const printerInterface = $('setPrinterInterface') ? $('setPrinterInterface').value : (SETTINGS.printerInterface || 'browser');
  let printerTarget = '';
  if (printerInterface === 'spooler') {
    printerTarget = $('setPrinterTarget') ? $('setPrinterTarget').value.trim() : '';
  } else if (printerInterface === 'network') {
    printerTarget = $('setPrinterIP') ? $('setPrinterIP').value.trim() : '';
  }

  const secInterface = $('setSecPrinterInterface') ? $('setSecPrinterInterface').value : 'spooler';
  let secTarget = '';
  if (secInterface === 'spooler') {
    secTarget = $('setSecPrinterTarget') ? $('setSecPrinterTarget').value.trim() : '';
  } else if (secInterface === 'network') {
    secTarget = $('setSecPrinterIP') ? $('setSecPrinterIP').value.trim() : '';
  }

  const payload = {
    ...SETTINGS,
    companyName: $('setCompany').value.trim(),
    brandEn: $('setBrandEn').value.trim(),
    brandTa: sanitizeTamilBrand($('setBrandTa').value),
    tagline: $('setTagline').value.trim(),
    address: $('setAddr').value.trim(),
    phone: $('setPhone').value.trim(),
    fssai: $('setFssai').value.trim(),
    gstin: $('setGstin').value.trim(),
    email: $('setEmail') ? $('setEmail').value.trim() : (SETTINGS.email || ''),
    billPrefix: $('setPrefix').value.trim(),
    financialYear: $('setFY').value.trim(),
    footerNoteEn: $('setFooterEn').value.trim(),
    footerNoteTa: sanitizeTamilFooter($('setFooterTa').value),
    logoPrimary: (SETTINGS && SETTINGS.logoPrimary) || '',
    logoSecondary: (SETTINGS && SETTINGS.logoSecondary) || '',
    authorisedSign: (SETTINGS && SETTINGS.authorisedSign) || '',
    bankHolderName: $('setBankHolder') ? $('setBankHolder').value.trim() : (SETTINGS.bankHolderName || ''),
    bankName: $('setBankName') ? $('setBankName').value.trim() : (SETTINGS.bankName || ''),
    bankAccountNo: $('setBankAcc') ? $('setBankAcc').value.trim() : (SETTINGS.bankAccountNo || ''),
    bankIfsc: $('setBankIfsc') ? $('setBankIfsc').value.trim().toUpperCase() : (SETTINGS.bankIfsc || ''),
    bankBranch: $('setBankBranch') ? $('setBankBranch').value.trim() : (SETTINGS.bankBranch || ''),
    upiId: $('setUpiId') ? $('setUpiId').value.trim() : (SETTINGS.upiId || ''),
    showBankDetails: $('setShowBankDetails') ? $('setShowBankDetails').checked : (SETTINGS.showBankDetails !== false),
    showUpiQr: $('setShowUpiQr') ? $('setShowUpiQr').checked : (SETTINGS.showUpiQr !== false),
    secondaryBackupDir: $('setSecondaryBackupDir') ? $('setSecondaryBackupDir').value.trim() : (SETTINGS.secondaryBackupDir || ''),
    defaultPrinter: $('setPaperSize') ? $('setPaperSize').value : (SETTINGS.paperSize || 'a4'),
    gstDefaultOn: $('setDefaultGSTMode').value === 'true',
    masterPin: masterPin,

    // Hardware Printer Config
    printerInterface: printerInterface,
    printerTarget: printerTarget,
    printerPort: parseInt($('setPrinterPort') ? $('setPrinterPort').value : '9100', 10) || 9100,
    printerType: $('setPrinterType') ? $('setPrinterType').value : (SETTINGS.printerType || 'thermal'),
    paperSize: $('setPaperSize') ? $('setPaperSize').value : (SETTINGS.paperSize || 'a4'),
    orientation: $('setOrientation') ? $('setOrientation').value : (SETTINGS.orientation || 'portrait'),
    colorMode: $('setColorMode') ? $('setColorMode').value : (SETTINGS.colorMode || 'color'),
    thermalPaperSize: ($('setPaperSize') && $('setPaperSize').value === '58mm') ? '58mm' : '80mm',
    thermalSize: ($('setPaperSize') && $('setPaperSize').value === '58mm') ? '58mm' : '80mm',
    printCopies: parseInt($('setPrintCopies') ? $('setPrintCopies').value : '1', 10) || 1,
    autoCut: $('setAutoCut') ? $('setAutoCut').checked : true,
    cashDrawer: $('setCashDrawer') ? $('setCashDrawer').checked : false,
    autoPrintMobile: $('setAutoPrintMobile') ? $('setAutoPrintMobile').checked : true,

    // Secondary Printer Config
    secPrinterEnabled: $('setSecPrinterEnabled') ? $('setSecPrinterEnabled').checked : false,
    secPrinterInterface: secInterface,
    secPrinterTarget: secTarget,
    secPrinterPort: 9100
  };

  try {
    SETTINGS = await api('PUT', '/api/settings', payload);
    if (IS_MASTER_MODE && SETTINGS.masterPin) {
      localStorage.setItem('farm2bill_admin_token', SETTINGS.masterPin);
    }
    applySettingsToUI();
    recalcCart();
    populateSettingsForm();
    showToast('✅ Settings saved & synchronized with Billing Counter.', 'success', 3000);
  } catch (err) {
    showToast('❌ Failed to save settings: ' + err.message, 'danger', 4000);
  }
}

// --------------------------------------------------------------------------
// Hardware Multi-Printer UI Handlers & Direct Print Dispatcher
// --------------------------------------------------------------------------

function onPaperSizeChange() {
  const paperSelect = $('setPaperSize');
  if (!paperSelect) return;
  if ($('setDefaultPrinter')) $('setDefaultPrinter').value = paperSelect.value;
}

function onPrinterTypeChange() {
  const pType = $('setPrinterType') ? $('setPrinterType').value : 'thermal';
  const paperSelect = $('setPaperSize');
  const docSettings = $('boxDocumentSettings');
  const thermalSettings = $('boxThermalSettings');

  if (docSettings) docSettings.style.display = (pType === 'document') ? 'flex' : 'none';
  if (thermalSettings) thermalSettings.style.display = (pType === 'thermal') ? 'flex' : 'none';

  if (paperSelect) {
    const curVal = paperSelect.value;
    if (pType === 'thermal') {
      paperSelect.innerHTML = `
        <option value="80mm">🧻 Standard 80mm Roll (48 Columns — Preferred)</option>
        <option value="58mm">🧻 Compact 58mm Roll (32 Columns Portable)</option>
      `;
      if (curVal === '58mm') paperSelect.value = '58mm';
      else paperSelect.value = '80mm';
    } else {
      paperSelect.innerHTML = `
        <option value="a4">📄 Standard A4 Corporate Tax Invoice (210 x 297 mm)</option>
        <option value="a5">📑 Compact A5 Half Sheet / Delivery Memo (148 x 210 mm)</option>
        <option value="letter">📄 Letter Sheet (8.5 x 11 in)</option>
      `;
      if (curVal === 'a5' || curVal === 'letter') paperSelect.value = curVal;
      else paperSelect.value = 'a4';
    }
    if ($('setDefaultPrinter')) $('setDefaultPrinter').value = paperSelect.value;
  }
}

function onPrinterSelectChange() {
  const select = $('setPrinterTarget');
  if (!select || !select.value) return;
  const name = select.value.toLowerCase();
  const typeSelect = $('setPrinterType');
  if (!typeSelect) return;

  // Auto-detect standard office / inkjet / laserjet desktop printers (like HP Smart Tank)
  const isDesktop = name.includes('smart tank') || name.includes('laserjet') || name.includes('deskjet') ||
                    name.includes('ink tank') || name.includes('epson l') || name.includes('canon g') ||
                    name.includes('brother dcp') || name.includes('pdf') || name.includes('xps');

  if (isDesktop) {
    typeSelect.value = 'document';
  } else {
    typeSelect.value = 'thermal';
  }
  onPrinterTypeChange();
}

async function loadInstalledPrintersList() {
  try {
    const res = await api('GET', '/api/printers');
    const printers = (res && res.printers) || [];
    const select = $('setPrinterTarget');
    const secSelect = $('setSecPrinterTarget');

    const currentPrimary = (SETTINGS && SETTINGS.printerTarget) || (select ? select.value : '');
    const currentSec = (SETTINGS && SETTINGS.secPrinterTarget) || (secSelect ? secSelect.value : '');

    if (select) {
      if (printers.length === 0) {
        select.innerHTML = '<option value="">-- No Windows Printers Detected (Use Network IP or Browser) --</option>';
      } else {
        select.innerHTML = '<option value="">-- Select Installed Windows Printer --</option>' +
          printers.map(p => `<option value="${escapeHtml(p)}" ${p === currentPrimary ? 'selected' : ''}>${escapeHtml(p)}</option>`).join('');
      }
    }

    if (secSelect) {
      if (printers.length === 0) {
        secSelect.innerHTML = '<option value="">-- No Windows Printers Detected --</option>';
      } else {
        secSelect.innerHTML = '<option value="">-- Select Secondary Printer --</option>' +
          printers.map(p => `<option value="${escapeHtml(p)}" ${p === currentSec ? 'selected' : ''}>${escapeHtml(p)}</option>`).join('');
      }
    }
  } catch (err) {
    console.warn('Could not enumerate printers:', err);
  }
}

function togglePrinterInterfaceUI() {
  const iface = $('setPrinterInterface') ? $('setPrinterInterface').value : 'browser';
  const spoolerBox = $('groupSpoolerPrinter');
  const netBox = $('groupNetworkPrinter');

  if (spoolerBox) spoolerBox.style.display = (iface === 'spooler') ? 'block' : 'none';
  if (netBox) netBox.style.display = (iface === 'network') ? 'flex' : 'none';

  if (iface === 'spooler') {
    loadInstalledPrintersList();
  }
}

function toggleSecPrinterUI() {
  const enabled = $('setSecPrinterEnabled') && $('setSecPrinterEnabled').checked;
  const group = $('groupSecPrinter');
  if (group) group.style.display = enabled ? 'block' : 'none';
  if (enabled) {
    toggleSecPrinterTargetUI();
  }
}

function toggleSecPrinterTargetUI() {
  const iface = $('setSecPrinterInterface') ? $('setSecPrinterInterface').value : 'spooler';
  const spoolerBox = $('secPrinterSpoolerBox');
  const netBox = $('secPrinterNetworkBox');
  if (spoolerBox) spoolerBox.style.display = (iface === 'spooler') ? 'block' : 'none';
  if (netBox) netBox.style.display = (iface === 'network') ? 'block' : 'none';
}

async function testHardwarePrinterSlip() {
  const iface = $('setPrinterInterface') ? $('setPrinterInterface').value : 'browser';
  if (iface === 'browser') {
    const paperSize = $('setPaperSize') ? $('setPaperSize').value : (SETTINGS.paperSize || '80mm');
    if (paperSize === 'a4' || paperSize === 'a5' || paperSize === 'letter') {
      PrintEngine.renderTestSlipA4(SETTINGS);
    } else {
      PrintEngine.renderTestSlip80mm(SETTINGS);
    }
    return;
  }

  let target = '';
  if (iface === 'spooler') {
    target = $('setPrinterTarget') ? $('setPrinterTarget').value.trim() : '';
    if (!target) {
      showToast('⚠️ Please select a Windows Printer first', 'warning', 3500);
      return;
    }
  } else if (iface === 'network') {
    target = $('setPrinterIP') ? $('setPrinterIP').value.trim() : '';
    if (!target) {
      showToast('⚠️ Please enter Printer IP Address first', 'warning', 3500);
      return;
    }
  }

  const port = parseInt($('setPrinterPort') ? $('setPrinterPort').value : '9100', 10) || 9100;
  const printerType = $('setPrinterType') ? $('setPrinterType').value : (SETTINGS.printerType || 'thermal');
  const paperSize = $('setPaperSize') ? $('setPaperSize').value : (SETTINGS.paperSize || '80mm');
  const orientation = $('setOrientation') ? $('setOrientation').value : (SETTINGS.orientation || 'portrait');
  const colorMode = $('setColorMode') ? $('setColorMode').value : (SETTINGS.colorMode || 'color');

  try {
    showToast('🖨 Sending test receipt in background...', 'info', 2500);
    const res = await api('POST', '/api/printers/test', {
      target: target,
      interface: iface,
      port: port,
      printerType: printerType,
      paperSize: paperSize,
      orientation: orientation,
      colorMode: colorMode
    });
    showToast(`🖨 Test print sent to ${target}`, 'success', 3500);
  } catch (err) {
    showToast(`❌ Test Print Failed: ${err.message}`, 'danger', 5000);
  }
}

async function printBillDirect(bill, format) {
  // Resolve effective format
  let effFormat = format;
  if (!effFormat || effFormat === 'default') {
    effFormat = SETTINGS.defaultPrinter || SETTINGS.paperSize || SETTINGS.thermalPaperSize || 'a4';
  }

  // Only open browser print dialog when explicitly configured for Browser Dialog mode
  if (SETTINGS.printerInterface === 'browser') {
    PrintEngine.print(bill, effFormat, SETTINGS);
    return true;
  }

  try {
    const res = await api('POST', '/api/print-direct', {
      bill: bill,
      billId: bill.id,
      format: effFormat
    });
    showToast(`🖨 Bill ${bill.billNo} sent to ${res.printerUsed || 'printer'}`, 'success', 3000);
    return true;
  } catch (err) {
    console.warn('Hardware direct print failed, falling back to browser print engine:', err);
    showToast(`⚠️ Direct print failed (${err.message}). Opening browser print...`, 'warning', 4500);
    PrintEngine.print(bill, effFormat, SETTINGS);
    return false;
  }
}

// Network / LAN Mobile Modal
async function showNetworkModal() {
  try {
    const info = await api('GET', '/api/network-info');
    const container = $('networkUrlsContainer');
    
    container.innerHTML = `
      <div style="font-size:14px; margin-bottom:10px; color:#1b5e20;">Open in any Mobile or Tablet on your Wi-Fi:</div>
      ${info.urls.map(u => `
        <div style="margin:6px 0;">
          <a href="${u}" target="_blank" style="color:#0284c7; text-decoration:underline;">${u}</a>
        </div>
      `).join('')}
    `;

    // Render offline QR Code pointing to the mobile billing URL
    const targetUrl = info.urls[0] || `http://${window.location.host}`;
    const qrContainer = $('qrcodeDisplay');
    qrContainer.innerHTML = '';
    if (typeof QRCode !== 'undefined') {
      new QRCode(qrContainer, {
        text: targetUrl,
        width: 180,
        height: 180,
        colorDark: "#1b5e20",
        colorLight: "#ffffff",
        correctLevel: QRCode.CorrectLevel.M
      });
    } else {
      qrContainer.innerHTML = `<a href="${targetUrl}" target="_blank" style="font-size:14px; color:#0284c7;">${targetUrl}</a>`;
    }
    const tipDiv = document.createElement('div');
    tipDiv.style.cssText = 'font-size:11px; color:#64748b; margin-top:6px;';
    tipDiv.textContent = 'Scan to open on phone camera';
    qrContainer.appendChild(tipDiv);

    $('networkModal').classList.add('active');
  } catch (err) {
    alert('Network info failed: ' + err.message);
  }
}

function closeNetworkModal() {
  $('networkModal').classList.remove('active');
}

function closeAllModals() {
  closeProductModal();
  closeAdjustModal();
  closeNetworkModal();
  closePrintQueueModal();
}

// --------------------------------------------------------------------------
// Toast Notification Engine
// --------------------------------------------------------------------------
function showToast(message, type = 'success', duration = 3500) {
  const container = $('toastNotificationContainer');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast-message ${type}`;
  toast.innerHTML = `<span>${type === 'success' ? '✅' : '🔔'}</span> <span>${escapeHtml(message)}</span>`;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.transition = 'opacity 0.4s ease, transform 0.4s ease';
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';
    setTimeout(() => toast.remove(), 400);
  }, duration);
}

// --------------------------------------------------------------------------
// Mobile POS View Switcher & Floating Cart Bar
// --------------------------------------------------------------------------
function switchMobilePosView(view) {
  CURRENT_MOBILE_POS_VIEW = view;
  const catPanel = $('posCatalogPanel');
  const cartPanel = $('posCartPanel');
  const btnCatalog = $('btnShowCatalog');
  const btnCart = $('btnShowCart');
  const floatingBar = $('mobileFloatingCartBar');

  if (window.innerWidth <= 850) {
    if (view === 'cart') {
      if (catPanel) catPanel.classList.add('mobile-hidden');
      if (cartPanel) cartPanel.classList.remove('mobile-hidden');
      if (btnCatalog) btnCatalog.classList.remove('active');
      if (btnCart) btnCart.classList.add('active');
      if (floatingBar) floatingBar.style.display = 'none';
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      if (catPanel) catPanel.classList.remove('mobile-hidden');
      if (cartPanel) cartPanel.classList.add('mobile-hidden');
      if (btnCatalog) btnCatalog.classList.add('active');
      if (btnCart) btnCart.classList.remove('active');
      updateMobileFloatingCart();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  } else {
    // Desktop / Tablet landscape shows both side-by-side
    if (catPanel) catPanel.classList.remove('mobile-hidden');
    if (cartPanel) cartPanel.classList.remove('mobile-hidden');
    if (floatingBar) floatingBar.style.display = 'none';
  }
}

function updateMobileFloatingCart() {
  const floatingBar = $('mobileFloatingCartBar');
  const badge = $('mobileCartItemCount');
  if (!floatingBar) return;

  const count = CART.reduce((sum, it) => sum + (it.qty || 1), 0);
  const total = CART.reduce((sum, it) => sum + (it.qty * it.price), 0);

  if (badge) badge.textContent = count;

  if (window.innerWidth <= 850 && CURRENT_MOBILE_POS_VIEW === 'catalog' && count > 0) {
    $('mfcbCount').textContent = `${count} item${count > 1 ? 's' : ''} in bill`;
    $('mfcbTotal').textContent = formatINR(total);
    floatingBar.style.display = 'flex';
  } else {
    floatingBar.style.display = 'none';
  }
}

window.addEventListener('resize', () => {
  switchMobilePosView(CURRENT_MOBILE_POS_VIEW);
});

// --------------------------------------------------------------------------
// Master System Print Queue Spooler & Management
// --------------------------------------------------------------------------
let printQueuePollTimer = null;

function startMasterPrintQueuePoller() {
  if (printQueuePollTimer) return;
  checkMasterPrintQueue();
  printQueuePollTimer = setInterval(checkMasterPrintQueue, 2500);
}

async function checkMasterPrintQueue() {
  if (!IS_MASTER_MODE) return;
  try {
    const res = await api('GET', '/api/print-queue?status=pending');
    const badge = $('printQueueBadge');
    const count = res.pendingCount || 0;
    if (badge) {
      badge.textContent = count;
      badge.style.display = count > 0 ? 'inline-block' : 'none';
    }

    const autoPrint = localStorage.getItem('farm2bill_autoprint') !== 'false';
    if (autoPrint && res.jobs && res.jobs.length > 0) {
      for (const job of res.jobs) {
        if (job.status === 'pending' && job.bill) {
          let ok = false;
          // Trigger print on Master System's physical hardware printer or browser preview
          if (SETTINGS.printerInterface === 'browser') {
            PrintEngine.print(job.bill, job.format, SETTINGS);
            ok = true;
          } else {
            ok = await printBillDirect(job.bill, job.format);
          }
          if (ok) {
            // Mark completed in queue ONLY IF printing actually succeeded!
            await api('POST', `/api/print-queue/${job.id}/complete`);
            showToast(`🔔 Remote Bill #${job.billNo} received & printed!`, 'info', 4000);
            loadDashboard();
            loadBills();
          } else {
            showToast(`❌ Remote Bill #${job.billNo} print failed! Job kept in queue for retry.`, 'danger', 5000);
          }
        }
      }
      checkMasterPrintQueue();
    }
  } catch (err) {
    // Silent ignore for minor polling hiccups
  }
}

async function showPrintQueueModal() {
  $('printQueueModal').classList.add('active');
  const autoPrintToggle = $('autoPrintToggle');
  if (autoPrintToggle) {
    autoPrintToggle.checked = localStorage.getItem('farm2bill_autoprint') !== 'false';
  }
  loadPrintQueueModalData();
}

function closePrintQueueModal() {
  $('printQueueModal').classList.remove('active');
}

function toggleAutoPrintRemote(checked) {
  localStorage.setItem('farm2bill_autoprint', checked ? 'true' : 'false');
  showToast(checked ? '⚡ Auto-print enabled for incoming mobile bills' : '⏸ Auto-print paused. Bills will wait in queue.');
}

async function loadPrintQueueModalData() {
  const tbody = $('printQueueTableBody');
  if (!tbody) return;
  try {
    const res = await api('GET', '/api/print-queue');
    const jobs = res.jobs || [];
    if (!jobs.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="center muted-text" style="padding:24px;">No print jobs in queue</td></tr>`;
      return;
    }

    tbody.innerHTML = jobs.map(j => {
      const isPending = j.status === 'pending';
      const timeStr = new Date(j.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const cust = j.bill && j.bill.customer ? j.bill.customer.name : '-';
      const total = j.bill ? formatINR(j.bill.grandTotal) : '-';

      return `
        <tr>
          <td><b>${escapeHtml(j.billNo)}</b></td>
          <td style="font-size:12px;">${timeStr}</td>
          <td><span style="font-size:11px; font-family:monospace; background:#e2e8f0; padding:2px 6px; border-radius:4px;">${escapeHtml(j.clientIp || 'LAN')}</span></td>
          <td>${escapeHtml(cust)}</td>
          <td style="font-weight:700;">${total}</td>
          <td><span class="status-badge ${j.status}">${j.status}</span></td>
          <td class="center">
            ${isPending ? 
              `<button class="btn btn-sm btn-primary" onclick="executeManualPrintJob('${j.id}')">🖨️ Print Now</button>` : 
              `<button class="btn btn-sm btn-secondary" onclick="executeManualPrintJob('${j.id}')">Reprint</button>`
            }
            <button class="del-btn" onclick="deletePrintJob('${j.id}')" title="Delete job">✕</button>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="center" style="color:red; padding:16px;">Failed to load queue: ${err.message}</td></tr>`;
  }
}

async function executeManualPrintJob(jobId) {
  try {
    const res = await api('GET', '/api/print-queue');
    const job = (res.jobs || []).find(j => j.id === jobId);
    if (!job || !job.bill) {
      showToast('Job or bill data not found', 'warning', 3000);
      return;
    }
    let ok = false;
    if (SETTINGS.printerInterface === 'browser') {
      PrintEngine.print(job.bill, job.format, SETTINGS);
      ok = true;
    } else {
      ok = await printBillDirect(job.bill, job.format);
    }
    if (ok) {
      await api('POST', `/api/print-queue/${job.id}/complete`);
      showToast(`🖨 Bill ${job.billNo} printed successfully!`, 'success', 3000);
    }
    loadPrintQueueModalData();
    checkMasterPrintQueue();
  } catch (err) {
    showToast('Print error: ' + err.message, 'danger', 4000);
  }
}

async function deletePrintJob(jobId) {
  try {
    await api('DELETE', `/api/print-queue/${jobId}`);
    loadPrintQueueModalData();
    checkMasterPrintQueue();
  } catch (err) {
    alert('Delete error: ' + err.message);
  }
}

async function clearFinishedPrintJobs() {
  try {
    await api('DELETE', '/api/print-queue');
    loadPrintQueueModalData();
    checkMasterPrintQueue();
    showToast('🧹 Cleared printed jobs from history');
  } catch (err) {
    alert('Clear error: ' + err.message);
  }
}

function downloadBackupJSON() {
  window.open('/api/backup', '_blank');
}

async function restoreBackupFile(input) {
  const file = input.files[0];
  if (!file) return;

  try {
    const text = await file.text();
    const json = JSON.parse(text);
    await api('POST', '/api/restore', json);
    alert('✅ Database restored successfully. Reloading...');
    location.reload();
  } catch (err) {
    alert('Restore failed: ' + err.message);
  }
}

async function restoreDbBackupFile(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  const ok = await showAppConfirm(
    'Restore .db Backup',
    `Restore full SQLite database from "${file.name}"?\n\nA safety snapshot of your current database will be saved automatically before restoring.`,
    'Yes, Restore Database'
  );
  if (!ok) {
    input.value = '';
    return;
  }
  try {
    const formData = new FormData();
    formData.append('file', file);
    const headers = {};
    const adminToken = localStorage.getItem('farm2bill_admin_token');
    if (adminToken) headers['X-Admin-Token'] = adminToken;
    const resp = await fetch('/api/restore-db', {
      method: 'POST',
      headers,
      body: formData,
    });
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(res.error || 'Failed to restore .db backup');
    }
    showToast('✅ Database (.db) restored! Reloading...', 'success', 2500);
    setTimeout(() => location.reload(), 800);
  } catch (err) {
    showToast('❌ .db Restore failed: ' + err.message, 'error', 5000);
  } finally {
    input.value = '';
  }
}

// Bootstrap on DOM Load
window.addEventListener('DOMContentLoaded', initApp);

// --------------------------------------------------------------------------
// Phase 1 & 2 Helpers: POS B2B Toggle, Backup Now & Styled Confirm Modal
// --------------------------------------------------------------------------
function togglePosB2BDetails() {
  const row = $('gstDetailsRow');
  const btn = $('btnToggleB2BDetails');
  if (!row) return;
  const isHidden = row.style.display === 'none' || row.style.display === '';
  row.style.display = isHidden ? 'flex' : 'none';
  if (btn) btn.textContent = isHidden ? '− Hide B2B / Address' : '+ B2B / Address';
}

async function loadBackupStatus() {
  const el = $('backupStatusText');
  if (!el || !IS_MASTER_MODE) return;
  try {
    const res = await api('GET', '/api/backup/now');
    if (res.lastBackup) {
      el.innerHTML = `✅ Last Auto-Backup: <b>${escapeHtml(res.lastBackup)}</b> (${res.count || 0} snapshots stored)`;
    } else {
      el.innerHTML = `ℹ️ No snapshots yet in <code>${escapeHtml(res.primaryDir || 'backups')}</code>`;
    }
  } catch (err) {
    el.textContent = 'Backup status unavailable';
  }
}

async function triggerBackupNow() {
  try {
    showToast('💾 Creating database snapshot...', 'info', 2500);
    const res = await api('POST', '/api/backup/now');
    loadBackupStatus();
    if (res.secondaryWarning) {
      showToast(`⚠️ Primary backup saved, secondary folder error: ${res.secondaryWarning}`, 'warning', 5000);
    } else if (res.secondaryPath) {
      showToast(`✅ Backup saved to primary & secondary folder!`, 'success', 4000);
    } else {
      showToast(`✅ Database backup snapshot created!`, 'success', 3500);
    }
  } catch (err) {
    showToast(`❌ Backup failed: ${err.message}`, 'danger', 4500);
  }
}

let _appConfirmResolver = null;
function showAppConfirm(title, message, okLabel = 'Confirm') {
  return new Promise((resolve) => {
    const modal = $('appConfirmModal');
    if (!modal) {
      resolve(window.confirm(message));
      return;
    }
    _appConfirmResolver = resolve;
    if ($('appConfirmTitle')) $('appConfirmTitle').textContent = title || 'Confirm Action';
    if ($('appConfirmMessage')) $('appConfirmMessage').textContent = message || '';
    if ($('appConfirmOkBtn')) $('appConfirmOkBtn').textContent = okLabel;
    modal.classList.add('active');
  });
}

function resolveAppConfirm(result) {
  const modal = $('appConfirmModal');
  if (modal) modal.classList.remove('active');
  if (_appConfirmResolver) {
    const fn = _appConfirmResolver;
    _appConfirmResolver = null;
    fn(!!result);
  }
}

// --------------------------------------------------------------------------
// Multi-FPO Onboarding Wizard, Bulk CSV Import & System Diagnostics
// --------------------------------------------------------------------------
function openOnboardingWizard(isManual) {
  const modal = $('fpoOnboardingModal');
  if (!modal) return;
  const s = SETTINGS || {};
  if ($('obCompanyName')) $('obCompanyName').value = (s.companyName && s.companyName !== 'Farmer Producer Company') ? s.companyName : '';
  if ($('obBrandEn')) $('obBrandEn').value = (s.brandEn && s.brandEn !== 'FPO Store') ? s.brandEn : '';
  if ($('obBillPrefix')) $('obBillPrefix').value = s.billPrefix || 'FPO';
  if ($('obAddress')) $('obAddress').value = s.address || '';
  if ($('obPhone')) $('obPhone').value = s.phone || '';
  if ($('obGstin')) $('obGstin').value = s.gstin || '';
  if ($('obFssai')) $('obFssai').value = s.fssai || '';
  if ($('obUpiId')) $('obUpiId').value = s.upiId || '';
  if ($('obMasterPin')) $('obMasterPin').value = '';
  modal.classList.add('active');
}

function closeOnboardingWizard() {
  const modal = $('fpoOnboardingModal');
  if (modal) modal.classList.remove('active');
}

async function saveOnboardingWizard() {
  const companyName = ($('obCompanyName')?.value || '').trim();
  const billPrefix = ($('obBillPrefix')?.value || '').trim().toUpperCase();
  const newPin = ($('obMasterPin')?.value || '').trim();

  if (!companyName) {
    showToast('Please enter your FPO Legal Company Name.', 'error');
    $('obCompanyName')?.focus();
    return;
  }
  if (!billPrefix) {
    showToast('Please enter an Invoice Bill Prefix (e.g. CFPC).', 'error');
    $('obBillPrefix')?.focus();
    return;
  }
  if (newPin && newPin.length < 4) {
    showToast('Master Admin PIN must be at least 4 characters.', 'error');
    $('obMasterPin')?.focus();
    return;
  }

  const updated = Object.assign({}, SETTINGS || {}, {
    companyName,
    brandEn: ($('obBrandEn')?.value || '').trim() || companyName,
    billPrefix,
    address: ($('obAddress')?.value || '').trim(),
    phone: ($('obPhone')?.value || '').trim(),
    gstin: ($('obGstin')?.value || '').trim().toUpperCase(),
    fssai: ($('obFssai')?.value || '').trim(),
    upiId: ($('obUpiId')?.value || '').trim(),
    onboardingCompleted: true,
  });
  if (newPin) {
    updated.masterPin = newPin;
  }

  const logoInput = $('obLogoInput');
  if (logoInput && logoInput.files && logoInput.files[0]) {
    try {
      updated.logoPrimary = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(logoInput.files[0]);
      });
    } catch (_) {}
  }

  try {
    SETTINGS = await api('POST', '/api/settings', updated);
    applySettingsToUI();
    populateSettingsForm();
    closeOnboardingWizard();
    showToast('✅ FPO setup saved! Ready for billing.', 'success');
    if (!localStorage.getItem('farm2bill_tutorial_done')) {
      setTimeout(() => startAppTutorial(), 450);
    }
  } catch (err) {
    showToast('Failed to save FPO setup: ' + err.message, 'error');
  }
}

function downloadProductCSVTemplate() {
  const csv = [
    'NameEn,NameTa,Category,Variant,HSN,Barcode,GSTPct,Price,MRP,Stock,LowAlert,Unit',
    'Cold Pressed Coconut Oil 1L,தேங்காய் எண்ணெய் 1லி,Oils,1 Litre,1513,8901513010001,5,270,280,50,10,Bottle',
    'Organic Millet Flour 500g,சிறுதானிய மாவு 500கி,Grains,500 g,1102,,0,65,70,40,10,Pack'
  ].join('\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'fpo_products_template.csv';
  a.click();
  URL.revokeObjectURL(url);
}

async function importProductsCSV(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  try {
    const csvText = await file.text();
    const res = await api('POST', '/api/products/import', { csv: csvText });
    PRODUCTS = await api('GET', '/api/products');
    await loadCategories();
    renderProductsGrid();
    if (typeof loadInventoryTable === 'function') loadInventoryTable();
    showToast(`✅ Imported ${res.imported || 0} products (${res.skipped || 0} skipped).`, 'success');
  } catch (err) {
    showToast('CSV Import failed: ' + err.message, 'error');
  } finally {
    input.value = '';
  }
}

async function loadSystemDiagnostics() {
  const box = $('systemDiagnosticsBox');
  if (!box) return;
  box.innerHTML = 'Running diagnostics...';
  try {
    const d = await api('GET', '/api/diagnostics');
    const badge = (ok, labelOk, labelFail) => ok
      ? `<span style="color:#15803d; font-weight:700;">✅ ${labelOk}</span>`
      : `<span style="color:#dc2626; font-weight:700;">❌ ${labelFail}</span>`;
    const secLine = d.secondaryBackupDir
      ? badge(d.secondaryBackupWritable, `Writable (${d.secondaryBackupDir})`, `Not Writable (${d.secondaryBackupDir})`)
      : '<span style="color:#64748b;">Not configured</span>';
    const pinLine = d.usingDefaultPin
      ? '<span style="color:#d97706; font-weight:700;">⚠ Still using default PIN (1234) — change in Settings</span>'
      : '<span style="color:#15803d; font-weight:700;">✅ Custom PIN active</span>';
    box.innerHTML = `
      <div><b>Database:</b> ${badge(d.dbWritable, 'Read/Write OK', d.dbError || 'Error')} — <code>${d.dbPath || '-'}</code></div>
      <div><b>Records:</b> ${d.productsCount ?? 0} Products | ${d.billsCount ?? 0} Bills | ${d.customersCount ?? 0} Customers</div>
      <div><b>Daily Backups:</b> ${d.backupCount ?? 0} snapshots (Last: ${d.lastBackup || 'None yet'})</div>
      <div><b>External Backup:</b> ${secLine}</div>
      <div><b>Printers Detected:</b> ${d.printersCount ?? 0} (Default: ${d.defaultPrinter || 'None'})</div>
      <div><b>Admin Security:</b> ${pinLine}</div>
    `;
  } catch (err) {
    box.innerHTML = `<span style="color:#dc2626;">Diagnostics failed: ${err.message}</span>`;
  }
}

// --------------------------------------------------------------------------
// Interactive Game-Style Walkthrough Tutorial
// --------------------------------------------------------------------------
const TUTORIAL_STEPS = [
  {
    selector: '.brand-cluster',
    tab: 'dash',
    title: '🌾 Welcome to Farm2Bill!',
    desc: 'Your offline-first billing, GST, and inventory suite for Farmer Producer Companies. Let us take a quick 30-second tour!'
  },
  {
    selector: 'button[data-tab="dash"]',
    tab: 'dash',
    title: '📊 Executive Dashboard',
    desc: 'Track today’s sales, monthly revenue, low-stock alerts, and profit summary at a glance.'
  },
  {
    selector: 'button[data-tab="pos"]',
    tab: 'pos',
    title: '🧾 Fast POS Billing (Press F2)',
    desc: 'Click products or scan barcodes, switch between multiple customer carts, and print 80mm thermal receipts or A4 GST invoices in one click.'
  },
  {
    selector: 'button[data-tab="inventory"]',
    tab: 'inventory',
    title: '🛢 Stock & Bulk CSV Import',
    desc: 'Add products one by one or click "Import CSV" to upload your entire FPO catalog in seconds.'
  },
  {
    selector: 'button[data-tab="customers"]',
    tab: 'customers',
    title: '👥 Customers & Credit Ledger',
    desc: 'Auto-saved by phone number. View purchase history, B2B GSTIN, and track credit balances or advances.'
  },
  {
    selector: 'button[data-tab="bills"]',
    tab: 'bills',
    title: '📑 Sales, Returns & GST Reports',
    desc: 'Reprint 80mm/A4 bills, issue product returns, and export Excel / GSTR-1 CA reports anytime.'
  },
  {
    selector: 'button[data-tab="settings"]',
    tab: 'settings',
    title: '⚙ Settings, Printers & Backups',
    desc: 'Upload your FPO logos, set Bank/UPI QR options, configure direct printers, and restore .json or .db backups.'
  },
  {
    selector: '#btnStartTutorial',
    tab: 'dash',
    title: '🎓 You Are All Set!',
    desc: 'Click this Tutorial button anytime in the top bar to replay this walkthrough for new staff members.'
  }
];

let _tutStepIdx = 0;

function startAppTutorial() {
  const overlay = $('tutorialOverlay');
  if (!overlay) return;
  _tutStepIdx = 0;
  overlay.style.display = 'block';
  renderTutorialStep();
}

function nextTutorialStep() {
  if (_tutStepIdx >= TUTORIAL_STEPS.length - 1) {
    endAppTutorial(true);
    return;
  }
  _tutStepIdx++;
  renderTutorialStep();
}

function prevTutorialStep() {
  if (_tutStepIdx > 0) {
    _tutStepIdx--;
    renderTutorialStep();
  }
}

function endAppTutorial(markDone) {
  const overlay = $('tutorialOverlay');
  if (overlay) overlay.style.display = 'none';
  if (markDone) {
    try { localStorage.setItem('farm2bill_tutorial_done', '1'); } catch (_) {}
  }
}

function renderTutorialStep() {
  const step = TUTORIAL_STEPS[_tutStepIdx];
  if (!step) return;
  if (step.tab && typeof switchTab === 'function') {
    switchTab(step.tab);
  }

  $('tutorialStepBadge').textContent = `Step ${_tutStepIdx + 1} of ${TUTORIAL_STEPS.length}`;
  $('tutorialTitle').textContent = step.title;
  $('tutorialDesc').textContent = step.desc;
  $('btnTutPrev').style.visibility = _tutStepIdx === 0 ? 'hidden' : 'visible';
  $('btnTutNext').textContent = _tutStepIdx === TUTORIAL_STEPS.length - 1 ? '✅ Finish!' : 'Next →';

  setTimeout(() => {
    const target = document.querySelector(step.selector);
    const spot = $('tutorialSpotlight');
    const card = $('tutorialCard');
    if (!spot || !card) return;

    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      const rect = target.getBoundingClientRect();
      const pad = 6;
      spot.style.display = 'block';
      spot.style.top = Math.max(4, rect.top - pad) + 'px';
      spot.style.left = Math.max(4, rect.left - pad) + 'px';
      spot.style.width = (rect.width + pad * 2) + 'px';
      spot.style.height = (rect.height + pad * 2) + 'px';

      const cardW = 340;
      const cardH = card.offsetHeight || 190;
      let top = rect.bottom + 14;
      if (top + cardH > window.innerHeight - 12) {
        top = Math.max(12, rect.top - cardH - 14);
      }
      let left = rect.left;
      if (left + cardW > window.innerWidth - 12) {
        left = Math.max(12, window.innerWidth - cardW - 12);
      }
      card.style.top = top + 'px';
      card.style.left = left + 'px';
    } else {
      spot.style.display = 'none';
      card.style.top = '50%';
      card.style.left = '50%';
    }
  }, 60);
}
