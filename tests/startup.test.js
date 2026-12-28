'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const index = read('public/index.html');
const startup = read('public/startup.js');
const app = read('public/app.js');

function events(object = {}) {
  const listeners = new Map();
  return Object.assign(object, {
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(callback);
    },
    emit(type, event = {}) { for (const callback of listeners.get(type) || []) callback(event); },
  });
}

function fixture({ cached = false, ready = false, initFailed = false } = {}) {
  const nodes = {
    startupScreen: { hidden: false },
    startupMessage: {}, startupDetail: {},
    appRoot: { hidden: true, inert: true },
  };
  const assets = ['styles.css', 'surveillance.css', 'app.js'].map((file) => ({
    tagName: file.endsWith('.css') ? 'LINK' : 'SCRIPT',
    href: '/' + file, src: '/' + file, media: 'print', sheet: cached ? {} : null,
    hasAttribute: (name) => name === 'data-startup-asset',
  }));
  const document = events({
    documentElement: { dataset: { appReady: String(ready), appFailed: String(initFailed) } },
    getElementById: (id) => nodes[id],
    querySelectorAll: () => assets,
  });
  const window = events();
  const timers = new Map();
  vm.runInNewContext(startup, {
    document, window, URL, location: new URL('https://crm.example/'), console: { warn() {} },
    setTimeout: (callback) => { const id = timers.size + 1; timers.set(id, callback); return id; },
    clearTimeout: (id) => timers.delete(id),
  });
  return { nodes, assets, document, window, timers };
}

test('entry HTML renders fallback before assets; forms are inert until initialization', () => {
  assert.match(index, /id="appRoot" hidden inert/);
  assert.ok(index.indexOf('id="startupScreen"') < index.indexOf('src="/startup.js"'));
  assert.ok(index.indexOf('id="startupScreen"') < 2048);
  for (const link of index.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)) {
    assert.match(link[0], /media="print"/);
    assert.match(link[0], /data-startup-asset/);
  }
  for (const name of ['app', 'print-forms-model', 'print-forms', 'surveillance']) {
    assert.ok(index.includes(`src="/${name}.js" defer data-startup-asset`));
  }
  assert.match(index, /<\/div>\s*<div id="printOutput">/);
});

test('all inline bootstrap and diagnostic code is explicitly allowed by CSP', () => {
  const server = read('lib/app.js');
  const generatedCsp = JSON.parse(read('lib/client-csp.json'));
  for (const file of ['public/index.html', 'public/connection.html']) {
    for (const match of read(file).matchAll(/<(style|script)(?: [^>]*)?>([\s\S]*?)<\/\1>/g)) {
      if (!match[2]) continue;
      const hash = crypto.createHash('sha256').update(match[2].replace(/\r\n/g, '\n')).digest('base64');
      assert.ok(server.includes(`'sha256-${hash}'`) || [...generatedCsp.scripts, ...generatedCsp.styles].includes(`'sha256-${hash}'`), `Missing CSP hash for ${file} ${match[1]}`);
    }
  }
  assert.ok(Buffer.byteLength(read('public/connection.html')) < 8192);
});

test('cached styles and already initialized app unlock safely even if startup script arrives late', () => {
  const { nodes, assets, timers } = fixture({ cached: true, ready: true });
  assert.equal(nodes.appRoot.hidden, false);
  assert.equal(nodes.appRoot.inert, false);
  assert.equal(nodes.startupScreen.hidden, true);
  assert.equal(assets[0].media, 'all');
  assert.equal(timers.size, 0);
});

test('CSS stall keeps fallback visible; late download can still finish loading', () => {
  const { nodes, assets, document, timers } = fixture({ ready: true });
  [...timers.values()][0]();
  assert.equal(nodes.appRoot.hidden, true);
  assert.equal(nodes.appRoot.inert, true);
  assert.match(nodes.startupDetail.textContent, /styles.css/);
  for (const asset of assets.slice(0, 2)) {
    asset.sheet = {};
    document.emit('load', { target: asset });
  }
  assert.equal(nodes.appRoot.hidden, false);
});

test('missing script or initialization failure never enables native form submission', () => {
  const { nodes, assets, window, document } = fixture({ cached: true });
  window.emit('error', { target: assets[2] });
  document.documentElement.dataset.appReady = 'true';
  document.emit('crm:ready');
  assert.equal(nodes.appRoot.inert, true);
  assert.match(nodes.startupDetail.textContent, /ASSET_FAILED/);
  assert.match(nodes.startupDetail.textContent, /app.js/);
  const failed = fixture({ cached: true, ready: true, initFailed: true });
  assert.equal(failed.nodes.appRoot.hidden, true);
  assert.match(failed.nodes.startupDetail.textContent, /APP_INIT/);
});

test('ready event alone does not unlock the UI while styles are still missing', () => {
  const { nodes, document } = fixture();
  document.documentElement.dataset.appReady = 'true';
  document.emit('crm:ready');
  assert.equal(nodes.appRoot.hidden, true);
});

function apiFixture(fetch, resilient = false) {
  const context = vm.createContext({
    document: { addEventListener() {} }, window: { crmResilientLoading: resilient }, fetch, AbortController, TextDecoder, setTimeout, clearTimeout,
  });
  vm.runInContext(app, context);
  return context;
}

test('saved schedule employee stays selected even when absent from the active directory', () => {
  const context = apiFixture(async () => {});
  context.document.createElement = (tagName) => ({ tagName, dataset: {}, children: [], append(child) { this.children.push(child); } });
  vm.runInContext(`state.canEditSchedule = true; state.canManageAllSchedule = true;
    state.employeeOptions = [{ id: 'active', fullName: 'Active Test' }]; state.runnerOptions = [];`, context);
  for (const rowType of ['employee', 'runner']) {
    context.savedRow = { employeeId: 'archived', employeeName: 'Archived Test', rowType };
    const cell = vm.runInContext('scheduleEmployeeCell(savedRow)', context);
    const select = cell.children[0];
    assert.equal(select.value, 'archived');
    assert.equal(select.children.find((option) => option.value === 'archived').textContent, 'Archived Test (сохраненная строка)');
    assert.equal(select.children.find((option) => option.value === 'archived').selected, true);
    assert.equal(context.savedRow.employeeId, 'archived');
    assert.equal(vm.runInContext('state.employeeOptions.length', context), 1);
    assert.equal(vm.runInContext('state.runnerOptions.length', context), 0);
  }
  vm.runInContext("state.canManageAllSchedule = false; state.user = { id: 'active' };", context);
  const readOnly = vm.runInContext('scheduleEmployeeCell(savedRow)', context);
  assert.equal(readOnly.textContent, 'Archived Test');
  assert.equal(readOnly.children.length, 0);
});

test('schedule and filtered employee payroll edit the same positive manual advance and update totals live', () => {
  const context = apiFixture(async () => {});
  function node(tagName) {
    return {
      tagName, children: [], dataset: {}, attributes: {}, className: '',
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(key, value) { this.attributes[key] = value; },
      setCustomValidity(message) { this.validationMessage = message; },
      classList: { toggle() {} },
    };
  }
  context.document.createElement = node;
  context.schedule = { month: '2026-12', daysInMonth: 31, pointId: 'p1', rows: [
    { employeeId: 'e1', id: 'r1', employeeName: 'Name', manualAdvance: '15', advanceCard: '10', salaryCard: '20',
      days: { 1: { rateRub: '100' }, 16: { rateRub: '200', issuedCount: '4' } } },
    { employeeId: 'e2', id: 'r2', employeeName: 'Other', manualAdvance: '', days: {} },
  ] };
  context.schedule.summaryRows = structuredClone(context.schedule.rows);
  context.body = node('tbody');
  context.footer = node('tfoot');
  const evaluate = (code) => vm.runInContext(code, context);
  evaluate(`state.schedule = schedule; state.user = { role: 'owner', id: 'owner' };
    state.canEditSchedule = state.canManageAllSchedule = state.canViewScheduleFinancials = true;
    els.summaryBody = body; els.summaryFooter = footer; renderScheduleSummary();`);
  const index = evaluate("visibleSummaryColumns().findIndex((column) => column.key === 'manualAdvance')");
  assert.equal(evaluate('visibleSummaryColumns()')[index + 1].key, 'advanceTotal');
  assert.equal(evaluate('employeePayrollColumns()')[index + 1].key, 'manualAdvance');
  assert.equal(evaluate('employeePayrollColumns()')[index + 2].key, 'advanceTotal');
  const line = context.body.children[0];
  const input = line.children[index].children[0];
  assert.match(input.attributes['aria-label'], /Аванс ручной/);
  assert.equal(input.value, '15');
  line.querySelector = (selector) => line.children.find((cell) => cell.className.includes(selector.slice(1)));
  input.closest = () => line;
  input.matches = (selector) => selector === '.summary-input';
  context.input = input;
  for (const bad of ['0', '0,00', '-10', '1e3', '3,141', 'a', '10000001']) {
    input.value = bad;
    evaluate('updateSummaryInput({target: input})');
    assert.ok(input.validationMessage);
  }
  input.value = '32,50';
  evaluate('updateSummaryInput({target: input}); renderScheduleSummary()');
  assert.equal(input.validationMessage, '');
  const saved = evaluate('scheduleRowsForSave()')[0];
  assert.equal(saved.manualAdvance, '32,50');
  assert.equal(saved.previousManualAdvance, '15');
  assert.equal(context.body.children[0].children[index].children[0].value, '32,50');
  const total = context.footer.children[0].children;
  for (const [offset, expected] of ['32,5', '90', '167,5', '352,5'].entries()) {
    assert.equal(total[index + offset].textContent, expected);
  }
  evaluate('state.canViewScheduleFinancials = state.canManageAllSchedule = false; state.user = { role: "employee", id: "e1" };');
  assert.equal(evaluate('visibleSummaryColumns().some(c => c.key === "manualAdvance")'), false);
  assert.equal(evaluate('scheduleRowsForSummary().length'), 1);
  assert.equal(evaluate('summaryInputCell(schedule.rows[0], "manualAdvance").children.length'), 0);
  context.schedule.summaryRows[0].personalSalaryTotal = 185;
  context.schedule.rows[0].manualAdvance = '';
  assert.equal(evaluate('calculateEmployeeSummary(schedule.rows[0], 31).salaryTotal'), 185);
  context.schedule.rows[0].days[16].rateRub = '220';
  assert.equal(evaluate('calculateEmployeeSummary(schedule.rows[0], 31).salaryTotal'), 205);

  context.data = { id: 'p1:e1', pointId: 'p1', employeeId: 'e1', manualAdvance: '15', salaryTotal: '185', payrollFund: '335', advanceTotal: '90' };
  context.other = { ...context.data, pointId: 'p2', id: 'p2:e1' };
  const columns = evaluate('employeePayrollColumns()');
  const payrollIndex = columns.findIndex((column) => column.key === 'manualAdvance');
  const readOnly = evaluate('buildEmployeePayrollRow(data, employeePayrollColumns(), false)');
  assert.equal(readOnly.children[payrollIndex].children.length, 0);
  context.payrollFooter = node('tfoot');
  evaluate(`state.selectedReportId = 'employee-payroll';
    state.employeePayrollFilters.pointId = 'p1';
    state.employeePayrollReport = { rows: [data, other], canEditAdvances: true };
    els.reportContent = payrollFooter;`);
  const row = evaluate('buildEmployeePayrollRow(data, employeePayrollColumns(), true)');
  const reportInput = row.children[payrollIndex].children[0];
  const foot = evaluate('buildEmployeePayrollFooter(calculateEmployeePayrollTotals([data], employeePayrollColumns()), employeePayrollColumns())');
  row.querySelector = (selector) => row.children.find((cell) => selector.includes(`"${cell.dataset.payrollField}"`));
  context.payrollFooter.querySelector = (selector) => foot.children[0].children.find((cell) => selector.includes(`"${cell.dataset.payrollTotal}"`));
  reportInput.closest = (selector) => selector === 'tr' ? row : reportInput;
  context.reportInput = reportInput;
  for (const value of ['2', '250', '250,50']) {
    reportInput.value = value;
    evaluate('handleReportContentInput({ target: reportInput })');
  }
  assert.equal(context.data.salaryTotal, -50.5);
  assert.equal(context.data.payrollFund, 570.5);
  assert.equal(context.data.advanceTotal, '90');
  assert.equal(context.other.manualAdvance, '15');
  assert.equal(foot.children[0].children[payrollIndex].textContent, '250,5');
  assert.equal(foot.children[0].children[payrollIndex + 3].textContent, '570,5');
  reportInput.value = '';
  evaluate('handleReportContentInput({ target: reportInput })');
  assert.equal(context.data.salaryTotal, 200);
  assert.equal(context.data.payrollFund, 320);
});

test('management report keeps aligned column metadata, accessible inputs, full addresses and totals', () => {
  const context = apiFixture(async () => {});
  function node(tagName) {
    const el = { tagName, dataset: {}, attributes: {}, children: [], className: '',
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(key, value) { this.attributes[key] = value; },
      removeAttribute(key) { delete this.attributes[key]; },
      querySelector() { return null; },
    };
    el.classList = { add(name) { el.className += ` ${name}`; }, remove() {}, toggle() {} };
    return el;
  }
  context.document.createElement = node;
  context.reportContent = node('div');
  context.heading = node('h3');
  context.saveButton = node('button');
  context.rowData = { pointId: 'point', pointName: 'Тестовая точка', address: 'Полный длинный адрес с номером дома и помещения',
    number: 1, salary: '100', rent: '20', manager: '14', utilities: '5', reward: '200', taxRate: '8', profitDistributionRate: '100',
    notes: { pointName: { text: 'Примечание', createdByName: 'Автор' } } };
  vm.runInContext(`els.reportContent = reportContent; els.reportDetailsTitle = heading; els.saveAdminPayrollReport = saveButton;
    state.permissions.canManageReports = true;
    state.managementReport = { title: 'Управленческий отчет', month: '2026-11', rows: [rowData] };
    renderManagementReport();`, context);
  const wrap = context.reportContent.children[0];
  assert.match(wrap.className, /management-report-wrap/);
  assert.equal(wrap.tabIndex, 0);
  assert.equal(wrap.attributes.role, 'region');
  const [columns, head, body, foot] = wrap.children[0].children;
  const keys = columns.children.map((col) => col.dataset.managementColumn);
  assert.equal(keys.length, 22);
  for (const section of [head, body, foot]) assert.deepEqual(section.children[0].children.map((cell) => cell.dataset.managementColumn), keys);
  assert.ok(head.children[0].children.every((cell) => cell.scope === 'col'));
  const cells = body.children[0].children;
  assert.equal(cells[2].children[0].textContent, context.rowData.address);
  assert.equal(cells[2].children[0].title, context.rowData.address);
  assert.equal(cells[5].children[0].attributes['aria-label'], 'Коммуналка: Тестовая точка');
  assert.equal(cells[5].children[0].disabled, false);
  assert.equal(cells[1].children[0].children[0].textContent, 'Примечание');
  const footer = foot.children[0].children;
  assert.equal(footer[0].textContent, '');
  assert.equal(footer[1].textContent, 'Итого');
  assert.equal(footer[14].textContent, '139');
  assert.equal(footer[21].textContent, '45');
  vm.runInContext('state.permissions.canManageReports = false; renderManagementReport();', context);
  assert.equal(context.reportContent.children[0].children[0].children[2].children[0].children[5].children[0].disabled, true);
  vm.runInContext('state.managementReport.rows = []; renderManagementReport();', context);
  assert.equal(context.reportContent.children[0].children[0].children[2].children[0].children[0].colSpan, 22);
});

test('employee report checkboxes offer management only for partner and owner roles', () => {
  const context = apiFixture(async () => {});
  vm.runInContext(`state.reportOptions = [
    { id: 'expense-report', title: 'Expenses' },
    { id: 'management-report', title: 'Management', allowedRoles: ['owner', 'partner'] }
  ];`, context);
  for (const role of ['owner', 'partner', 'admin', 'employee', 'runner', 'installer']) {
    context.targetRole = role;
    const ids = JSON.parse(JSON.stringify(vm.runInContext('reportAccessOptions(targetRole).map((report) => report.id)', context)));
    assert.deepEqual(ids, ['owner', 'partner'].includes(role) ? ['expense-report', 'management-report'] : ['expense-report']);
  }
  assert.match(app, /reportAccessOptions\(role\), new Set\(user\?\.allowedReports/);
  assert.match(app, /buildAccessCheckboxes\('allowedReports', reportAccessOptions\(role\)\)/);
});

test('point cost forms submit only new dated entries and preserve zero', () => {
  const context = apiFixture(async () => {});
  const payload = (input) => {
    context.costValues = input;
    return JSON.parse(JSON.stringify(vm.runInContext('retailPointCostPayload(costValues)', context)));
  };
  assert.deepEqual(payload({ rentCost: '', rentCostEffectiveDate: '', managerCost: '' }), {});
  assert.deepEqual(payload({ managerCost: '0', managerCostEffectiveDate: '2026-07-01' }), { managerCost: '0', managerCostEffectiveDate: '2026-07-01' });
  assert.throws(() => payload({ rentCost: '500' }), /дату применения/);
  assert.throws(() => payload({ rentCostEffectiveDate: '2026-10-01' }), /укажите сумму/);
  assert.match(index, /data-point-cost-history="rentCost"/);
  assert.match(index, /data-point-cost-history="managerCost"/);
});

test('repair rows show a plain-text point address after the point and a missing-address notice', () => {
  const context = apiFixture(async () => {});
  context.document.createElement = (tagName) => ({ tagName, dataset: {}, children: [], append(child) { this.children.push(child); } });
  context.repair = { id: 'test', pointName: 'Test point', pointAddress: '<img src=x onerror=alert(1)> Test street', title: 'Test repair', createdAt: '2026-11-03T10:00:00.000Z', statusLabel: 'New' };
  const row = vm.runInContext('buildRepairRow(repair)', context);
  assert.equal(row.children.length, 10);
  assert.equal(row.children[1].textContent, 'Test point');
  assert.equal(row.children[2].textContent, context.repair.pointAddress);
  assert.equal(row.children[2].className, 'repair-address-cell');
  assert.equal(row.children[2].innerHTML, undefined);
  context.repair.pointAddress = '';
  assert.equal(vm.runInContext('buildRepairRow(repair).children[2].textContent', context), 'Адрес не указан');
});

test('repair status colours follow the value for editors and read-only users', () => {
  const context = apiFixture(async () => {});
  context.document.createElement = (tagName) => ({ tagName, dataset: {}, attributes: {}, children: [],
    append(child) { this.children.push(child); }, setAttribute(key, value) { this.attributes[key] = value; } });
  vm.runInContext(`state.repairStatuses = [
    { value: 'new', label: 'Новая' }, { value: 'in_progress', label: 'В работе' },
    { value: 'done', label: 'Выполнена' }, { value: 'canceled', label: 'Отменена' }
  ];`, context);
  for (const editable of [true, false]) {
    context.editable = editable;
    vm.runInContext('state.permissions.canManageRepairs = editable;', context);
    for (const status of ['new', 'in_progress', 'done', 'canceled']) {
      context.repair = { id: 'test', title: 'Test repair', status, statusLabel: status };
      const control = vm.runInContext('repairStatusCell(repair).children[0]', context);
      assert.equal(control.tagName, editable ? 'select' : 'span');
      assert.equal(control.className, 'repair-status');
      assert.equal(control.dataset.status, status);
      if (editable) {
        assert.equal(control.children.find(option => option.selected).value, status);
        assert.equal(control.attributes['aria-label'], 'Статус заявки: Test repair');
      } else assert.equal(control.textContent, status);
    }
  }
});

test('repair status colour changes immediately and restores saved status if saving fails', async () => {
  let fail = false;
  const context = apiFixture(async (_url, options) => {
    const status = JSON.parse(options.body).status;
    assert.equal(context.select.dataset.status, status);
    assert.equal(context.select.disabled, true);
    return { ok: !fail, status: fail ? 503 : 200,
      text: async () => JSON.stringify(fail ? { error: 'Save failed' } : { repair: { id: 'test', status } }) };
  });
  context.select = { value: 'done', dataset: { status: 'in_progress' },
    closest: () => ({ dataset: { repairId: 'test' } }) };
  context.event = { target: { closest: () => context.select } };
  vm.runInContext(`state.repairs = [{ id: 'test', status: 'in_progress' }];
    els.repairsNotice = {}; renderRepairs = () => {}; loadAudit = async () => {}; loadRepairs = async () => {};`, context);
  await vm.runInContext('handleRepairStatusChange(event)', context);
  assert.equal(context.select.dataset.status, 'done');
  assert.equal(vm.runInContext('state.repairs[0].status', context), 'done');
  assert.equal(context.select.disabled, false);
  fail = true;
  context.select.value = 'in_progress';
  await vm.runInContext('handleRepairStatusChange(event)', context);
  assert.equal(context.select.dataset.status, 'done');
  assert.equal(context.select.value, 'done');
  assert.equal(context.select.disabled, false);
});

test('repair deletion requires its own permission and confirmation; failed deletes preserve the row', async () => {
  const requests = [];
  let fail = false, confirmed = false, prompts = 0;
  const context = apiFixture(async (url, options) => {
    requests.push({ url, method: options.method });
    return { ok: !fail, status: fail ? 503 : 200, text: async () => JSON.stringify(fail ? { error: 'Drive unavailable' } : { repair: { id: 'test' } }) };
  });
  context.window.confirm = () => { prompts++; return confirmed; };
  context.document.createElement = (tagName) => ({ tagName, dataset: {}, children: [], append(child) { this.children.push(child); } });
  vm.runInContext(`state.repairs = [{ id: 'test', title: 'Test repair' }]; state.permissions.canManageRepairs = true;
    els.repairsNotice = {}; renderRepairs = () => {}; loadAudit = async () => {};`, context);
  assert.equal(vm.runInContext('repairActionsCell(state.repairs[0]).children.length', context), 0);
  vm.runInContext('state.permissions.canDeleteRepairs = true;', context);
  const button = vm.runInContext('repairActionsCell(state.repairs[0]).children[0]', context);
  assert.equal(button.textContent, 'Удалить');
  context.event = { target: { closest: () => button } };
  await vm.runInContext('handleRepairTableClick(event)', context);
  assert.equal(prompts, 1);
  assert.equal(requests.length, 0);
  confirmed = true;
  fail = true;
  await vm.runInContext('handleRepairTableClick(event)', context);
  assert.equal(vm.runInContext('state.repairs.length', context), 1);
  assert.equal(vm.runInContext('els.repairsNotice.textContent', context), 'Drive unavailable');
  assert.equal(button.disabled, false);
  fail = false;
  await vm.runInContext('handleRepairTableClick(event)', context);
  assert.equal(vm.runInContext('state.repairs.length', context), 0);
  assert.deepEqual(requests, [{ url: '/api/repairs/test', method: 'DELETE' }, { url: '/api/repairs/test', method: 'DELETE' }]);
  vm.runInContext('state.permissions.canDeleteRepairs = false;', context);
  await vm.runInContext('handleRepairTableClick(event)', context);
  assert.equal(prompts, 3);
});

test('API timeout covers response body stalls, not only HTTP headers', async () => {
  const context = apiFixture(async (_, options) => ({
    text: () => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('Aborted')))),
  }));
  await assert.rejects(vm.runInContext("api('/api/me', { timeoutMs: 5 })", context), /не передал полный ответ вовремя/);
});

test('write timeouts describe uncertain result and do not retry', async () => {
  let calls = 0;
  const context = apiFixture((_, options) => {
    calls++;
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('Aborted'))));
  });
  await assert.rejects(vm.runInContext("api('/api/schedule', { method: 'PUT', body: {}, timeoutMs: 5 })", context), /Результат операции неизвестен/);
  assert.equal(calls, 1);
});

test('API preserves unauthorized status and valid payloads', async () => {
  const denied = apiFixture(async () => ({ ok: false, status: 401, text: async () => '{"error":"Войдите"}' }));
  await assert.rejects(vm.runInContext("api('/api/me')", denied), (error) => error.status === 401);
  const success = apiFixture(async () => ({ ok: true, text: async () => '{"ok":true}' }));
  assert.equal((await vm.runInContext("api('/api/me')", success)).ok, true);
});

test('resilient API reads a complete JSON object without waiting for EOF or retrying writes', async () => {
  let calls = 0;
  const context = apiFixture(async () => {
    calls++;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"user":{"id":1}'));
      controller.enqueue(new TextEncoder().encode(',"ok":true}'));
    } }), { headers: { 'Content-Type': 'application/json' } });
  }, true);
  const result = await vm.runInContext("api('/api/example', { method: 'POST', body: {}, timeoutMs: 100 })", context);
  assert.equal(result.ok, true);
  assert.equal(result.user.id, 1);
  assert.equal(calls, 1);
});
