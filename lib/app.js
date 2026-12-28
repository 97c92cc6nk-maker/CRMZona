'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const os = require('os');
const tls = require('tls');
const { URL } = require('url');
const {
  assistantStatus,
  handleAssistantMessage,
} = require('./ai-assistant');
const printForms = require('./print-forms');
const surveillance = require('./surveillance');
const clientCsp = require('./client-csp.json');
const serveClientPart = require('./client-part');
const serveClientEntry = require('./client-entry');
const { sendGmailMessage } = require('./gmail-mailer');
const financialModel = require('./financial-model');
const financialRates = require('./financial-rates');
const financialHistory = require('./financial-history');
const financialForecast = require('./financial-forecast');

const ROOT_DIR = path.resolve(__dirname, '..');

loadEnvFile(path.join(ROOT_DIR, '.env'));

if (!process.env.DATA_DIR && process.env.VERCEL) {
  process.env.DATA_DIR = path.join(os.tmpdir(), 'crmzona-data');
}

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DEFAULT_DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT_DIR, 'data');
const RETAIL_POINT_SEED_FILE = path.join(ROOT_DIR, 'scripts', 'retail-points-seed-2026.json');
const PORT = process.env.PORT || 8080;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const BODY_LIMIT_BYTES = 8 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;
const MAX_RETAIL_POINT_DOCUMENT_BYTES = 10 * 1024 * 1024;
// Base64 expands the file by one third; leave room for JSON metadata.
const RETAIL_POINT_DOCUMENT_BODY_LIMIT = Math.ceil(MAX_RETAIL_POINT_DOCUMENT_BYTES / 3) * 4 + 64 * 1024;
const CAPTCHA_TTL_MS = 10 * 60 * 1000;

const ROLE_LABELS = {
  owner: 'Владелец',
  admin: 'Администратор',
  installer: 'Монтажник',
  partner: 'Партнер',
  runner: 'Бегунок',
  employee: 'Сотрудник',
};

const ACCESS_SECTIONS = [
  { id: 'employees', label: 'Сотрудники' },
  { id: 'points', label: 'Торговые точки' },
  { id: 'companies', label: 'Компании' },
  { id: 'schedule', label: 'Графики работ' },
  { id: 'reports', label: 'Отчеты' },
  { id: 'printForms', label: 'Печатные формы' },
  { id: 'surveillance', label: 'Видеонаблюдение' },
  { id: 'tasks', label: 'Задачи' },
  { id: 'requests', label: 'Заявки' },
  { id: 'repairs', label: 'Заявки на ремонт' },
  { id: 'expenses', label: 'Хозрасходы' },
  { id: 'claims', label: 'Претензии' },
  { id: 'development', label: 'Разработка' },
];

const REPORT_DIRECTORY = [
  { id: 'admin-payroll', title: 'Расчет ЗП админов' },
  { id: 'employee-payroll', title: 'Расчет ЗП сотрудников' },
  { id: 'expense-report', title: 'Хозрасходы' },
  { id: 'runner-report', title: 'Бегунки' },
  { id: 'management-report', title: 'Управленческий отчет', allowedRoles: ['owner', 'partner'] },
];

const REPORT_ACCESS_DEFAULTS_VERSION = 1;
const MANAGEMENT_REPORT_MANUAL_FIELDS = [
  'utilities',
  'accountingPayrollTaxesOther',
  'requirementsOffset',
  'revenue',
  'reward',
  'additionalIncome',
];
const MANAGEMENT_REPORT_CELL_FIELDS = [
  'number',
  'pointName',
  'address',
  'salary',
  'rent',
  ...MANAGEMENT_REPORT_MANUAL_FIELDS,
  'repair',
  'internet',
  'video',
  'other',
  'household',
  'manager',
  'totalExpenses',
  'issuedTotal',
  'averageCheck',
  'taxes',
  'profit',
];
const MANAGEMENT_REPORT_CELL_FIELD_SET = new Set(MANAGEMENT_REPORT_CELL_FIELDS);
const MANAGER_CONSTANT_ID = 'manager';
const DEFAULT_CONSTANTS = [
  {
    id: MANAGER_CONSTANT_ID,
    name: 'Управляющий',
    entries: [
      {
        id: 'manager-2026-08-01',
        value: '14000',
        effectiveDate: '2026-08-01',
        createdAt: new Date(0).toISOString(),
        createdBy: 'system',
      },
    ],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    updatedBy: 'system',
  },
];
const DEFAULT_COMPANY_TAX_RATE = '8';
const DEFAULT_RETAIL_POINT_PROFIT_DISTRIBUTION_RATE = '100';
const HALF_PROFIT_RETAIL_POINT_NAMES = new Set([
  'НАХАБИНО_41',
  'КРАСНОГОРСК_455',
  'ИСТРА_123',
  'WB Сказка',
  'КРАСНОГОРСК_452',
  'НИКОЛО_УРЮПИНО_4',
  'КРАСНОГОРСК_466',
].map(retailPointProfitDistributionKey));

const POINTS = [
  { id: 'moscow_6231', name: 'МОСКВА_6231' },
  { id: 'krasnogorsk_466', name: 'КРАСНОГОРСК_466' },
];

const DEFAULT_RETAIL_POINTS = POINTS.map((point) => ({
  id: point.id,
  name: point.name,
  address: '',
  landlord: '',
  legalEntity: '',
  rentCost: '',
  profitDistributionRate: defaultRetailPointProfitDistributionRate(point),
  ownerName: '',
  phone: '',
  email: '',
  comment: '',
  curatorAdminId: '',
  internet: {
    provider: '',
    payment: '',
    contractNumber: '',
    contractHolder: '',
    tariff: '',
    login: '',
    password: '',
  },
  video: {
    operator: '',
    camerasCount: '',
    contractNumber: '',
    contractHolder: '',
    tariff: '',
    login: '',
    password: '',
  },
  documents: [],
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
}));

const DEFAULT_COMPANIES = [];

const POINT_PAYMENT_METHODS = [
  { value: 'account', label: 'в лк' },
  { value: 'mobile', label: 'мобильный' },
  { value: 'link', label: 'по ссылке' },
  { value: 'invoice', label: 'по счету' },
];

const REPAIR_STATUSES = [
  { value: 'new', label: 'Новая' },
  { value: 'in_progress', label: 'В работе' },
  { value: 'done', label: 'Выполнена' },
  { value: 'canceled', label: 'Отменена' },
];

const REPAIR_PRIORITIES = [
  { value: 'normal', label: 'Обычная' },
  { value: 'high', label: 'Срочная' },
  { value: 'critical', label: 'Критичная' },
];

const REQUEST_PRIORITIES = [
  { value: 'normal', label: 'Обычная' },
  { value: 'high', label: 'Срочная' },
  { value: 'critical', label: 'Критичная' },
];

const REQUEST_TYPES = [
  { value: 'purchase', label: 'Закупка' },
  { value: 'complaint', label: 'Жалоба' },
  { value: 'suggestion', label: 'Предложение' },
];

const REQUEST_STATUSES = [
  { value: 'new', label: 'Новая' },
  { value: 'in_progress', label: 'В работе' },
  { value: 'done', label: 'Выполнена' },
  { value: 'rejected', label: 'Отклонена' },
];

const DEVELOPMENT_STATUSES = [
  { value: 'new', label: 'Новое' },
  { value: 'in_work', label: 'В работе' },
  { value: 'rejected', label: 'Отклонено' },
  { value: 'implemented', label: 'Внедрено' },
];

const CLAIM_STATUSES = [
  { value: 'new', label: 'Новая' },
  { value: 'review', label: 'На рассмотрении' },
  { value: 'withheld', label: 'Удержана' },
  { value: 'annulled', label: 'Аннулирована' },
];

const CLAIM_RESOLUTION_STATUSES = new Set(['withheld', 'annulled']);

const TASK_PRIORITIES = [
  { value: 'normal', label: 'Обычная' },
  { value: 'urgent', label: 'Срочная' },
];

const EXPENSE_PAYMENT_METHODS = [
  { value: 'corp_card', label: 'корп.карта' },
  { value: 'cash', label: 'наличные' },
  { value: 'card', label: 'карта' },
  { value: 'bank_account', label: 'С р/с' },
];

const EXPENSE_TYPES = [
  { value: 'household', label: 'Хозрасходы' },
  { value: 'internet', label: 'Интернет' },
  { value: 'video', label: 'Видеонаблюдение' },
  { value: 'repair', label: 'Ремонт' },
  { value: 'other', label: 'Прочее' },
];

const EMPLOYEE_DOCUMENT_TYPES = [
  { value: 'passport_first', label: 'Паспорт 1-ая' },
  { value: 'passport_registration', label: 'Паспорт Прописка' },
  { value: 'inn', label: 'ИНН' },
  { value: 'snils', label: 'СНИЛС' },
  { value: 'card_details', label: 'Реквизиты карты' },
  { value: 'employment_contract', label: 'Трудовой договор' },
  { value: 'other', label: 'Прочие документы' },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.pdf': 'application/pdf',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

class ApiError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

class Store {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.dataDir = dataDir;
    this.primaryDataDir = dataDir;
    this.fallbackDataDir = process.env.FALLBACK_DATA_DIR
      ? path.resolve(process.env.FALLBACK_DATA_DIR)
      : path.join(os.tmpdir(), 'smart-schedule-data');
    this.memory = new Map();
    this.storageWarning = null;
    this.ensureLayout();
  }

  ensureLayout() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.mkdirSync(path.join(this.dataDir, 'outbox'), { recursive: true });
      fs.mkdirSync(path.join(this.dataDir, 'receipts'), { recursive: true });
      this.assertWritableDataDir();
    } catch (error) {
      this.activateFallbackStorage(error);
    }

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'outbox'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'receipts'), { recursive: true });
    this.ensureJson('users.json', []);
    this.ensureJson('sessions.json', {});
    this.ensureJson('schedules.json', {});
    this.ensureJson('repairs.json', []);
    this.ensureJson('expenses.json', []);
    this.ensureJson('claims.json', []);
    this.ensureJson('development_proposals.json', []);
    this.ensureJson('tasks.json', []);
    this.ensureJson('requests.json', []);
    this.ensureJson('reports.json', {});
    this.ensureJson('constants.json', DEFAULT_CONSTANTS);
    this.ensureJson('retail_points.json', DEFAULT_RETAIL_POINTS);
    this.ensureJson('companies.json', DEFAULT_COMPANIES);
    syncRuntimePoints(this.loadJson('retail_points.json', DEFAULT_RETAIL_POINTS));
  }

  assertWritableDataDir() {
    const probe = path.join(this.dataDir, `.write-test-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
  }

  ensureJson(fileName, fallback) {
    const filePath = this.path(fileName);
    if (!fs.existsSync(filePath)) {
      this.saveJson(fileName, fallback);
    }
  }

  path(fileName) {
    return path.join(this.dataDir, fileName);
  }

  loadJson(fileName, fallback) {
    if (this.memory.has(fileName)) {
      return cloneJson(this.memory.get(fileName));
    }

    try {
      const raw = fs.readFileSync(this.path(fileName), 'utf8');
      return raw.trim() ? JSON.parse(raw) : fallback;
    } catch (error) {
      this.audit('storage.read_failed', { fileName, error: error.message });
      return fallback;
    }
  }

  saveJson(fileName, data) {
    const target = this.path(fileName);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    const serialized = JSON.stringify(data, null, 2);

    try {
      fs.writeFileSync(tmp, serialized, 'utf8');
      fs.renameSync(tmp, target);
    } catch (error) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // Best effort cleanup only.
      }

      try {
        fs.writeFileSync(target, serialized, 'utf8');
        this.audit('storage.direct_write_fallback', { fileName, error: error.message });
      } catch (fallbackError) {
        try {
          this.activateFallbackStorage(fallbackError);
          this.saveJson(fileName, data);
        } catch (fallbackStorageError) {
          this.memory.set(fileName, cloneJson(data));
          this.storageWarning = {
            persistent: false,
            fallback: 'memory',
            message: 'Файловое хранилище недоступно. Данные временно сохранены в памяти сервера до его перезапуска.',
            fileName,
            error: fallbackStorageError.message,
          };
          this.audit('storage.memory_write_fallback', {
            fileName,
            atomicError: error.message,
            directError: fallbackError.message,
            fallbackStorageError: fallbackStorageError.message,
          });
        }
      }
    }
  }

  activateFallbackStorage(error) {
    if (this.dataDir === this.fallbackDataDir) return;

    const previousDataDir = this.dataDir;
    fs.mkdirSync(this.fallbackDataDir, { recursive: true });
    fs.mkdirSync(path.join(this.fallbackDataDir, 'outbox'), { recursive: true });
    fs.mkdirSync(path.join(this.fallbackDataDir, 'receipts'), { recursive: true });

    for (const [fileName, fallback] of [
      ['users.json', []],
      ['sessions.json', {}],
      ['schedules.json', {}],
      ['repairs.json', []],
      ['expenses.json', []],
      ['claims.json', []],
      ['development_proposals.json', []],
      ['tasks.json', []],
      ['requests.json', []],
      ['reports.json', {}],
      ['constants.json', DEFAULT_CONSTANTS],
      ['retail_points.json', DEFAULT_RETAIL_POINTS],
      ['companies.json', DEFAULT_COMPANIES],
    ]) {
      const source = path.join(previousDataDir, fileName);
      const target = path.join(this.fallbackDataDir, fileName);
      if (fs.existsSync(target)) continue;

      let data = fallback;
      try {
        if (fs.existsSync(source)) {
          const raw = fs.readFileSync(source, 'utf8');
          data = raw.trim() ? JSON.parse(raw) : fallback;
        }
      } catch {
        data = fallback;
      }
      fs.writeFileSync(target, JSON.stringify(data, null, 2), 'utf8');
    }

    this.dataDir = this.fallbackDataDir;
    this.storageWarning = {
      persistent: true,
      fallback: 'disk',
      message: `Основное хранилище недоступно. Используется резервное дисковое хранилище: ${this.fallbackDataDir}.`,
      primaryDataDir: this.primaryDataDir,
      dataDir: this.dataDir,
      error: error.message,
    };
    this.audit('storage.disk_fallback_enabled', this.storageWarning);
  }

  audit(action, details = {}, actorId = null) {
    const event = {
      at: new Date().toISOString(),
      action,
      actorId,
      details: scrubForLog(details),
    };
    try {
      fs.appendFileSync(this.path('audit.log'), `${JSON.stringify(event)}\n`, 'utf8');
    } catch {
      // Avoid breaking the request path if logging itself is unavailable.
    }
  }

  listUsers() {
    return this.loadJson('users.json', []);
  }

  saveUsers(users) {
    this.saveJson('users.json', users);
  }

  getUserById(id) {
    return this.listUsers().find((user) => user.id === id) || null;
  }

  getUserByEmail(email) {
    const normalized = normalizeEmail(email);
    return this.listUsers().find((user) => user.email === normalized) || null;
  }

  getUserByPhone(phone) {
    const normalized = safeNormalizeRussianPhone(phone);
    if (!normalized) return null;
    return this.listUsers().find((user) => safeNormalizeRussianPhone(user.phone) === normalized) || null;
  }

  createUser({
    fullName,
    lastName = '',
    firstName = '',
    middleName = '',
    phone,
    email,
    password,
    role: requestedRole = null,
    allowedSections = [],
    allowedPoints = [],
    allowedReports = null,
    position = '',
    officialSalary = '',
    unofficialSalary = '',
    hireDate = '',
    officialEmployment = false,
    premiumEnabled = false,
    premiumAmount = '',
    premiumStartDate = '',
    premiumHistory = null,
    allowInitialOwner = true,
  }) {
    const users = this.listUsers();
    const nameParts = normalizeNameParts({ fullName, lastName, firstName, middleName });
    const normalizedPhone = normalizeRussianPhone(phone);
    const normalizedEmail = normalizeEmail(email);

    if (users.some((user) => user.email === normalizedEmail)) {
      throw new ApiError(409, 'Пользователь с таким email уже зарегистрирован.');
    }
    if (users.some((user) => safeNormalizeRussianPhone(user.phone) === normalizedPhone)) {
      throw new ApiError(409, 'Пользователь с таким телефоном уже зарегистрирован.');
    }

    const role = allowInitialOwner && users.length === 0
      ? 'owner'
      : normalizeAccountRole(requestedRole || 'employee');
    const premium = normalizePremiumFields({ premiumEnabled, premiumAmount, premiumStartDate });
    const normalizedPremiumHistory = Array.isArray(premiumHistory)
      ? normalizePremiumHistory(premiumHistory, { strict: true })
      : premiumHistoryFromFields(premium);
    const currentPremium = Array.isArray(premiumHistory)
      ? premiumFieldsFromHistory(normalizedPremiumHistory)
      : premium;
    const passwordRecord = hashPassword(password);
    const now = new Date().toISOString();
    const user = {
      id: crypto.randomUUID(),
      fullName: nameParts.fullName,
      lastName: nameParts.lastName,
      firstName: nameParts.firstName,
      middleName: nameParts.middleName,
      phone: normalizedPhone,
      email: normalizedEmail,
      position: normalizeText(position),
      officialSalary: normalizeOptionalNumber(officialSalary, 'Оф. оклад'),
      unofficialSalary: isEmployeeLikeRole(role) ? '' : normalizeOptionalNumber(unofficialSalary, 'Неоф. оклад'),
      hireDate: normalizeDateInput(hireDate),
      officialEmployment: Boolean(officialEmployment),
      premiumEnabled: currentPremium.premiumEnabled,
      premiumAmount: currentPremium.premiumAmount,
      premiumStartDate: currentPremium.premiumStartDate,
      premiumHistory: normalizedPremiumHistory,
      employeeDocuments: [],
      role,
      allowedSections: role === 'owner' ? allSectionIds() : normalizeAllowedSections(allowedSections),
      allowedPoints: normalizeAllowedPointsForRole(role, allowedPoints),
      allowedReports: normalizeAllowedReportsForRole(role, role === 'owner' ? allSectionIds() : allowedSections, allowedReports),
      reportAccessDefaultsVersion: REPORT_ACCESS_DEFAULTS_VERSION,
      password: passwordRecord,
      createdAt: now,
      updatedAt: now,
      archivedAt: '',
      archivedBy: '',
    };

    assertUniqueAdminPointAssignments(users, user);
    users.push(user);
    this.saveUsers(users);
    this.audit('user.registered', { userId: user.id, email: normalizedEmail, role });
    return sanitizeUser(user);
  }

  updateUser(actor, userId, patch) {
    const users = this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) {
      throw new ApiError(404, 'Пользователь не найден.');
    }
    if (target.role === 'owner' && target.id !== actor.id) {
      throw new ApiError(403, 'Карточку владельца нельзя менять из справочника сотрудников.');
    }

    const patchHasPremiumHistory = Object.prototype.hasOwnProperty.call(patch, 'premiumHistory');
    const patchHasSeparateName = ['lastName', 'firstName', 'middleName'].some((field) => (
      Object.prototype.hasOwnProperty.call(patch, field)
    ));
    const employee = validateEmployeeRecord({
      fullName: patchHasSeparateName && !Object.prototype.hasOwnProperty.call(patch, 'fullName')
        ? ''
        : patch.fullName ?? target.fullName,
      lastName: patchHasSeparateName ? patch.lastName ?? target.lastName : '',
      firstName: patchHasSeparateName ? patch.firstName ?? target.firstName : '',
      middleName: patchHasSeparateName ? patch.middleName ?? target.middleName : '',
      phone: patch.phone ?? target.phone,
      email: patch.email ?? target.email,
      position: patch.position ?? target.position,
      employmentDetails: patch.employmentDetails ?? target.employmentDetails,
      officialSalary: patch.officialSalary ?? target.officialSalary ?? '',
      unofficialSalary: patch.unofficialSalary ?? target.unofficialSalary ?? '',
      hireDate: patch.hireDate ?? target.hireDate,
      officialEmployment: patch.officialEmployment ?? target.officialEmployment,
      premiumEnabled: patch.premiumEnabled ?? target.premiumEnabled ?? false,
      premiumAmount: patch.premiumAmount ?? target.premiumAmount ?? '',
      premiumStartDate: patch.premiumStartDate ?? target.premiumStartDate ?? '',
      role: actor.role === 'owner' ? patch.role ?? target.role : target.role,
      allowedSections: patch.allowedSections ?? target.allowedSections ?? [],
      allowedPoints: patch.allowedPoints ?? target.allowedPoints ?? [],
      allowedReports: patch.allowedReports ?? target.allowedReports ?? effectiveAllowedReports(target),
      ...(patchHasPremiumHistory ? { premiumHistory: patch.premiumHistory } : {}),
    }, { allowOwner: target.role === 'owner' });
    const normalizedEmail = normalizeEmail(employee.email);
    const duplicate = users.find((user) => user.id !== userId && user.email === normalizedEmail);
    if (duplicate) {
      throw new ApiError(409, 'Пользователь с таким email уже зарегистрирован.');
    }
    const duplicatePhone = users.find((user) => (
      user.id !== userId && safeNormalizeRussianPhone(user.phone) === employee.phone
    ));
    if (duplicatePhone) {
      throw new ApiError(409, 'Пользователь с таким телефоном уже зарегистрирован.');
    }
    if (target.role === 'owner' && employee.role !== 'owner') {
      const ownerCount = users.filter((user) => user.role === 'owner').length;
      if (ownerCount <= 1) {
        throw new ApiError(400, 'Нельзя убрать последнего владельца.');
      }
    }
    const scopedEmployee = scopeEmployeeAccessForActor(actor, employee, target);
    assertCanGrantAccess(actor, scopedEmployee, target);
    assertUniqueAdminPointAssignments(users, {
      ...target,
      role: scopedEmployee.role,
      allowedPoints: scopedEmployee.allowedPoints,
    });

    Object.assign(target, {
      fullName: scopedEmployee.fullName,
      lastName: scopedEmployee.lastName,
      firstName: scopedEmployee.firstName,
      middleName: scopedEmployee.middleName,
      phone: scopedEmployee.phone,
      email: normalizedEmail,
      position: scopedEmployee.position,
      employmentDetails: scopedEmployee.employmentDetails,
      printFormsAccessConfigured: target.printFormsAccessConfigured || (actor.role === 'owner' && Object.hasOwn(patch, 'allowedSections')),
      surveillanceAccessConfigured: target.surveillanceAccessConfigured || (actor.role === 'owner' && Object.hasOwn(patch, 'allowedSections')),
      officialSalary: scopedEmployee.officialSalary,
      unofficialSalary: scopedEmployee.unofficialSalary,
      hireDate: scopedEmployee.hireDate,
      officialEmployment: scopedEmployee.officialEmployment,
      premiumEnabled: scopedEmployee.premiumEnabled,
      premiumAmount: scopedEmployee.premiumAmount,
      premiumStartDate: scopedEmployee.premiumStartDate,
      premiumHistory: scopedEmployee.premiumHistoryMode === 'replace'
        ? scopedEmployee.premiumHistory
        : mergePremiumHistory(target.premiumHistory, scopedEmployee),
      role: scopedEmployee.role,
      allowedSections: scopedEmployee.allowedSections,
      allowedPoints: scopedEmployee.allowedPoints,
      allowedReports: scopedEmployee.allowedReports,
      reportAccessDefaultsVersion: REPORT_ACCESS_DEFAULTS_VERSION,
      updatedAt: new Date().toISOString(),
    });
    this.saveUsers(users);
    this.audit('user.updated', { userId }, actor.id);
    return sanitizeUser(target);
  }

  async addEmployeeDocument(actor, userId, input) {
    if (!canManageUsers(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const users = this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) {
      throw new ApiError(404, 'Пользователь не найден.');
    }
    if (target.role === 'owner') {
      throw new ApiError(403, 'Документы владельца нельзя менять из справочника сотрудников.');
    }

    const documentType = normalizeEmployeeDocumentType(input.documentType);
    const upload = normalizeEmployeeDocumentUpload(input.file);
    upload.archiveName = employeeDocumentArchiveName(upload, target, documentType);
    const googleDrive = await archiveEmployeeDocumentToGoogleDrive(upload, target, documentType);

    const document = {
      id: upload.id,
      type: documentType.value,
      typeLabel: documentType.label,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      storedFile: googleDrive.status === 'uploaded' ? null : employeeStoredDocumentFile(upload),
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    };
    target.employeeDocuments = [...normalizeEmployeeDocuments(target.employeeDocuments), document];
    target.updatedAt = new Date().toISOString();
    this.saveUsers(users);
    this.audit('employee_document.created', {
      userId: target.id,
      documentId: document.id,
      type: document.type,
      googleDriveFileId: googleDrive.fileId || '',
      googleDriveStatus: googleDrive.status,
      storedFallback: googleDrive.status !== 'uploaded',
    }, actor.id);
    return {
      user: sanitizeUser(target),
      document: sanitizeEmployeeDocument(document, target.id),
    };
  }

  async getEmployeeDocumentFile(actor, userId, documentId) {
    if (!canManageUsers(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const users = this.listUsers();
    return employeeDocumentFileFromUsers(users, userId, documentId);
  }

  async deleteEmployeeDocument(actor, userId, documentId) {
    if (!canManageUsers(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const users = this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) {
      throw new ApiError(404, 'Пользователь не найден.');
    }
    const documents = normalizeEmployeeDocuments(target.employeeDocuments);
    const document = documents.find((item) => item.id === documentId);
    if (!document) {
      throw new ApiError(404, 'Документ не найден.');
    }

    const googleDriveCleanup = await deleteArchivedEmployeeDocumentFromGoogleDrive(document.googleDrive);
    if (['failed', 'unavailable'].includes(googleDriveCleanup.status)) {
      throw new ApiError(503, googleDriveCleanup.reason || 'Google Drive не удалил документ.');
    }

    target.employeeDocuments = documents.filter((item) => item.id !== documentId);
    target.updatedAt = new Date().toISOString();
    this.saveUsers(users);
    this.audit('employee_document.deleted', {
      userId: target.id,
      documentId: document.id,
      type: document.type,
      googleDriveFileId: document.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
    }, actor.id);
    return {
      user: sanitizeUser(target),
      document: sanitizeEmployeeDocument(document),
      googleDriveCleanup,
    };
  }

  deleteUser(actor, userId) {
    const users = this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) {
      throw new ApiError(404, 'Пользователь не найден.');
    }
    if (target.id === actor.id) {
      throw new ApiError(400, 'Нельзя удалить свою учетную запись.');
    }
    if (target.role === 'owner') {
      throw new ApiError(400, 'Владельца нельзя удалить из справочника сотрудников.');
    }

    this.saveUsers(users.filter((user) => user.id !== userId));
    this.deleteUserSessions(userId);
    this.removeUserFromSchedules(userId);
    this.audit('user.deleted', { userId, email: target.email }, actor.id);
    return sanitizeUser(target);
  }

  deleteUserSessions(userId) {
    const sessions = this.loadJson('sessions.json', {});
    let changed = false;
    for (const [sid, session] of Object.entries(sessions)) {
      if (session.userId === userId) {
        delete sessions[sid];
        changed = true;
      }
    }
    if (changed) {
      this.saveJson('sessions.json', sessions);
    }
  }

  removeUserFromSchedules(userId) {
    const schedules = this.loadJson('schedules.json', {});
    let changed = false;
    for (const schedule of Object.values(schedules)) {
      if (!Array.isArray(schedule.rows)) continue;
      const nextRows = schedule.rows.filter((row) => row.employeeId !== userId);
      if (nextRows.length !== schedule.rows.length) {
        schedule.rows = nextRows;
        schedule.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) {
      this.saveJson('schedules.json', schedules);
    }
  }

  updateUserRole(actor, userId, role) {
    if (!ROLE_LABELS[role]) {
      throw new ApiError(400, 'Неизвестный тип доступа.');
    }
    if (role !== 'owner') {
      normalizeAccountRole(role);
    }
    if (actor.role !== 'owner') {
      throw new ApiError(403, 'Только владелец может менять тип учетной записи.');
    }

    const users = this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) {
      throw new ApiError(404, 'Пользователь не найден.');
    }

    const ownerCount = users.filter((user) => user.role === 'owner').length;
    if (target.role === 'owner' && role !== 'owner' && ownerCount <= 1) {
      throw new ApiError(400, 'Нельзя убрать последнего владельца.');
    }

    target.role = role;
    target.allowedSections = role === 'owner' ? allSectionIds() : normalizeAllowedSections(target.allowedSections || []);
    target.allowedPoints = normalizeAllowedPointsForRole(role, target.allowedPoints || []);
    target.allowedReports = normalizeAllowedReportsForRole(role, target.allowedSections, target.allowedReports || []);
    assertUniqueAdminPointAssignments(users, target);
    target.updatedAt = new Date().toISOString();
    this.saveUsers(users);
    this.audit('user.role_changed', { userId, role }, actor.id);
    return sanitizeUser(target);
  }

  updatePassword(userId, newPassword, actorId = userId) {
    const users = this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) {
      throw new ApiError(404, 'Пользователь не найден.');
    }
    target.password = hashPassword(newPassword);
    target.updatedAt = new Date().toISOString();
    this.saveUsers(users);
    this.audit('user.password_changed', { userId }, actorId);
    return sanitizeUser(target);
  }

  createSession(userId) {
    const sessions = this.loadJson('sessions.json', {});
    const sid = crypto.randomBytes(32).toString('base64url');
    sessions[sid] = {
      userId,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    };
    this.saveJson('sessions.json', sessions);
    return sid;
  }

  getSession(sid) {
    if (!sid) return null;
    const sessions = this.loadJson('sessions.json', {});
    const session = sessions[sid];
    if (!session) return null;

    if (new Date(session.expiresAt).getTime() <= Date.now()) {
      delete sessions[sid];
      this.saveJson('sessions.json', sessions);
      return null;
    }
    return session;
  }

  deleteSession(sid) {
    const sessions = this.loadJson('sessions.json', {});
    if (sessions[sid]) {
      delete sessions[sid];
      this.saveJson('sessions.json', sessions);
    }
  }

  getSchedule(pointId, month, actor) {
    validatePointAndMonth(pointId, month);
    requireSectionAccess(actor, 'schedule');
    requireSchedulePointAccess(actor, pointId);
    const schedules = this.loadJson('schedules.json', {});
    const key = scheduleKey(pointId, month);
    const users = this.listUsers();
    const claims = normalizeClaims(this.loadJson('claims.json', []));
    applyMonthlyPremiumDistribution(schedules, users, month);
    applyMonthlyClaimDistribution(schedules, users, claims, month);
    const saved = schedules[key] || { pointId, month, rows: [], removedEmployeeIds: [], updatedAt: null, updatedBy: null };
    const employeeOptions = scheduleEmployeeOptions(actor, users, month, schedules, pointId);
    const displayEmployeeOptions = scheduleDisplayEmployeeOptions(actor, users, month, schedules, pointId);
    const runnerOptions = scheduleRunnerOptions(actor, users, month, schedules, pointId);
    const removedEmployeeIds = normalizeScheduleRemovedEmployeeIds(saved.removedEmployeeIds);
    const removedEmployeeSet = new Set(removedEmployeeIds);
    let rows = hydrateScheduleRows(saved.rows || [], users, getDaysInMonth(month), month)
      .filter((row) => scheduleRowBelongsToPoint(row, users, pointId));

    for (const employee of displayEmployeeOptions) {
      if (removedEmployeeSet.has(employee.id)) continue;
      const exists = rows.some((row) => row.employeeId === employee.id);
      if (!exists) {
        rows.push({
          id: crypto.randomUUID(),
          employeeId: employee.id,
          employeeName: employee.fullName,
          rowType: employee.rowType || 'employee',
          bonusExtra: employee.premium.active || employee.premium.assignedPointId ? employee.premium.amount : '',
          premiumActive: employee.premium.active,
          premiumStartDate: employee.premium.startDate,
          premiumAssignedPointId: employee.premium.assignedPointId || '',
          claims: '',
          claimAssignedPointId: '',
          days: {},
        });
      }
    }

    rows = applyPremiumToScheduleRows(rows, users, { ...schedules, [key]: { ...saved, rows } }, month, pointId);
    rows = applyClaimsToScheduleRows(rows, users, { ...schedules, [key]: { ...saved, rows } }, claims, month, pointId);

    const canSeePointRows = canManageAllSchedule(actor) || isEmployeeLikeRole(actor.role);
    const visibleRows = sanitizeScheduleRowsForActor(
      canSeePointRows ? rows : rows.filter((row) => row.employeeId === actor.id),
      actor,
    );
    const summaryRows = rows.filter((row) => row.rowType !== 'runner');
    const visibleSummaryRows = scheduleSummaryForActor(summaryRows, actor, month);

    return {
      ...saved,
      pointId,
      month,
      pointName: pointName(pointId),
      daysInMonth: getDaysInMonth(month),
      removedEmployeeIds,
      rows: visibleRows,
      summaryRows: visibleSummaryRows,
      employeeOptions: sanitizeScheduleEmployeeOptionsForActor(employeeOptions, actor),
      runnerOptions: sanitizeScheduleEmployeeOptionsForActor(runnerOptions, actor),
    };
  }

  saveSchedule(actor, pointId, month, rows, removedEmployeeIds = []) {
    validatePointAndMonth(pointId, month);
    requireSectionAccess(actor, 'schedule');
    requireSchedulePointAccess(actor, pointId);
    const users = this.listUsers();
    const schedules = this.loadJson('schedules.json', {});
    const employeeOptions = scheduleValidationEmployeeOptions(actor, users, month, schedules, pointId);
    const normalizedRows = validateScheduleRowsForSave(month, rows, employeeOptions, schedules[scheduleKey(pointId, month)], actor);
    const claims = normalizeClaims(this.loadJson('claims.json', []));
    const key = scheduleKey(pointId, month);
    const saved = schedules[key] || { pointId, month, rows: [], removedEmployeeIds: [], updatedAt: null, updatedBy: null };
    const existingRows = hydrateScheduleRows(saved.rows || [], users, getDaysInMonth(month), month);
    const scheduleRows = canManageAllSchedule(actor)
      ? normalizedRows
      : mergeSelfScheduleRows(existingRows, normalizedRows, actor.id);
    const scheduleRemovedEmployeeIds = canManageAllSchedule(actor)
      ? resolveScheduleRemovedEmployeeIds(saved, scheduleRows, removedEmployeeIds)
      : normalizeScheduleRemovedEmployeeIds(saved.removedEmployeeIds)
          .filter((id) => !scheduleRows.some((row) => row.employeeId === id));
    const schedule = {
      pointId,
      month,
      rows: scheduleRows,
      removedEmployeeIds: scheduleRemovedEmployeeIds,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    };

    schedules[key] = schedule;
    applyMonthlyPremiumDistribution(schedules, users, month);
    applyMonthlyClaimDistribution(schedules, users, claims, month);
    this.saveJson('schedules.json', schedules);
    this.audit('schedule.saved', { pointId, month, rows: normalizedRows.length }, actor.id);
    return this.getSchedule(pointId, month, actor);
  }

  listRepairs(actor) {
    requireSectionAccess(actor, 'repairs');
    const users = this.listUsers();
    const repairs = this.loadJson('repairs.json', []);
    const points = this.loadJson('retail_points.json', []);
    const allowedPointIds = new Set(visibleRepairPointsFor(actor).map((point) => point.id));
    const visible = canViewRepairsByOtherAuthors(actor)
      ? repairs.filter((repair) => allowedPointIds.has(repair.pointId))
      : repairs.filter((repair) => repair.createdBy === actor.id && allowedPointIds.has(repair.pointId));

    return visible
      .map((repair) => hydrateRepair(repair, users, points))
      .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());
  }

  async createRepair(actor, input) {
    requireSectionAccess(actor, 'repairs');
    const repair = validateRepairRequest(input);
    requireRepairPointAccess(actor, repair.pointId);
    const repairs = this.loadJson('repairs.json', []);
    const points = this.loadJson('retail_points.json', []);
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      pointId: repair.pointId,
      title: repair.title,
      description: repair.description,
      priority: repair.priority,
      status: 'new',
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
      attachments: [],
    };
    record.attachments = await createRepairAttachments(actor, record, input.attachments);
    repairs.push(record);
    this.saveJson('repairs.json', repairs);
    this.audit('repair.created', {
      repairId: record.id,
      pointId: record.pointId,
      priority: record.priority,
      attachments: record.attachments.length,
      googleDriveStatuses: record.attachments.map((attachment) => attachment.googleDrive?.status || 'unknown'),
    }, actor.id);
    return hydrateRepair(record, this.listUsers(), points);
  }

  getRepairAttachmentFile(actor, repairId, attachmentId) {
    const repairs = this.loadJson('repairs.json', []);
    const target = repairs.find((repair) => repair.id === repairId);
    assertCanViewRepair(actor, target);
    return repairAttachmentFileFromRepair(target, attachmentId);
  }

  updateRepair(actor, repairId, input) {
    if (!canManageRepairs(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const patch = validateRepairPatch(input);
    const repairs = this.loadJson('repairs.json', []);
    const target = repairs.find((repair) => repair.id === repairId);
    if (!target) {
      throw new ApiError(404, 'Заявка на ремонт не найдена.');
    }
    requireSectionAccess(actor, 'repairs');
    requireRepairPointAccess(actor, target.pointId);
    const points = this.loadJson('retail_points.json', []);

    Object.assign(target, {
      status: patch.status,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    this.saveJson('repairs.json', repairs);
    this.audit('repair.updated', { repairId: target.id, status: target.status }, actor.id);
    return hydrateRepair(target, this.listUsers(), points);
  }

  async deleteRepair(actor, repairId) {
    if (!canDeleteRepairs(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const repairs = this.loadJson('repairs.json', []);
    const target = repairs.find((repair) => repair.id === repairId);
    if (!target) throw new ApiError(404, 'Заявка на ремонт не найдена.');
    requireRepairPointAccess(actor, target.pointId);
    const points = this.loadJson('retail_points.json', []);
    const googleDriveCleanup = await deleteRepairAttachmentsFromGoogleDrive(target.attachments);
    const failed = googleDriveCleanup.find((item) => ['failed', 'unavailable'].includes(item.status));
    if (failed) {
      this.audit('repair.delete_failed', { repairId, googleDriveCleanupStatuses: googleDriveCleanup.map((item) => item.status) }, actor.id);
      throw new ApiError(503, `Заявка сохранена. Не удалось удалить вложения: ${failed.reason}`);
    }
    this.saveJson('repairs.json', repairs.filter((repair) => repair.id !== repairId));
    this.audit('repair.deleted', { repairId, pointId: target.pointId, attachments: googleDriveCleanup.length,
      googleDriveCleanupStatuses: googleDriveCleanup.map((item) => item.status) }, actor.id);
    return { repair: hydrateRepair(target, this.listUsers(), points), googleDriveCleanup };
  }

  listTasks(actor) {
    requireSectionAccess(actor, 'tasks');
    const users = this.listUsers();
    const tasks = normalizeTasks(this.loadJson('tasks.json', []));
    return tasks
      .filter((task) => canManageTasks(actor) || task.createdBy === actor.id || task.assigneeId === actor.id)
      .map((task) => hydrateTask(task, users))
      .sort((left, right) => taskSortTime(right) - taskSortTime(left));
  }

  async createTask(actor, input) {
    requireSectionAccess(actor, 'tasks');
    const users = this.listUsers();
    const task = validateTaskRequest(input, users);
    const tasks = normalizeTasks(this.loadJson('tasks.json', []));
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      title: task.title,
      assigneeId: task.assigneeId,
      priority: task.priority,
      deadline: task.deadline,
      description: task.description,
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
      attachments: [],
    };
    record.attachments = await createTaskAttachments(actor, record, input.attachments);
    tasks.push(record);
    this.saveJson('tasks.json', tasks);
    this.audit('task.created', {
      taskId: record.id,
      assigneeId: record.assigneeId,
      priority: record.priority,
      deadline: record.deadline,
      attachments: record.attachments.length,
      googleDriveStatuses: record.attachments.map((attachment) => attachment.googleDrive?.status || 'unknown'),
    }, actor.id);
    const emailDelivery = await sendTaskNotificationEmail(this, {
      task: record,
      assignee: users.find((user) => user.id === record.assigneeId),
      author: actor,
    });
    this.audit('task.notification_email', {
      taskId: record.id,
      assigneeId: record.assigneeId,
      status: emailDelivery.status,
      sourceUnavailable: Boolean(emailDelivery.sourceUnavailable),
      reason: emailDelivery.reason || '',
    }, actor.id);
    return {
      ...hydrateTask(record, users),
      emailDelivery: publicDelivery(emailDelivery),
    };
  }

  getTaskAttachmentFile(actor, taskId, attachmentId) {
    const tasks = normalizeTasks(this.loadJson('tasks.json', []));
    const target = tasks.find((task) => task.id === taskId);
    assertCanViewTask(actor, target);
    return taskAttachmentFileFromTask(target, attachmentId);
  }

  listRequests(actor) {
    const users = this.listUsers();
    const requests = normalizeRequests(this.loadJson('requests.json', []));
    return requests
      .filter((request) => canManageRequests(actor) || request.createdBy === actor.id)
      .map((request) => hydrateRequest(request, users))
      .sort((left, right) => requestSortTime(right) - requestSortTime(left));
  }

  async createRequest(actor, input) {
    const request = validateRequestRequest(input);
    requireRequestPointAccess(actor, request.pointId);
    const requests = normalizeRequests(this.loadJson('requests.json', []));
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      number: nextRequestNumber(requests),
      date: now.slice(0, 10),
      pointId: request.pointId,
      urgency: request.urgency,
      type: request.type,
      title: request.title,
      description: request.description,
      status: 'new',
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
      attachments: [],
    };
    record.attachments = await createRequestAttachments(actor, record, input.attachments);
    requests.push(record);
    this.saveJson('requests.json', requests);
    this.audit('request.created', {
      requestId: record.id,
      number: record.number,
      pointId: record.pointId,
      urgency: record.urgency,
      type: record.type,
      attachments: record.attachments.length,
      googleDriveStatuses: record.attachments.map((attachment) => attachment.googleDrive?.status || 'unknown'),
    }, actor.id);
    return hydrateRequest(record, this.listUsers());
  }

  getRequestAttachmentFile(actor, requestId, attachmentId) {
    const requests = normalizeRequests(this.loadJson('requests.json', []));
    const target = requests.find((request) => request.id === requestId);
    assertCanViewRequest(actor, target);
    return requestAttachmentFileFromRequest(target, attachmentId);
  }

  updateRequest(actor, requestId, input) {
    if (!canManageRequests(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const patch = validateRequestPatch(input);
    const requests = normalizeRequests(this.loadJson('requests.json', []));
    const target = requests.find((request) => request.id === requestId);
    if (!target) throw new ApiError(404, 'Заявка не найдена.');
    Object.assign(target, {
      status: patch.status,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    this.saveJson('requests.json', requests);
    this.audit('request.updated', { requestId: target.id, number: target.number, status: target.status }, actor.id);
    return hydrateRequest(target, this.listUsers());
  }

  async deleteRequest(actor, requestId) {
    if (!canManageRequests(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const requests = normalizeRequests(this.loadJson('requests.json', []));
    const index = requests.findIndex((request) => request.id === requestId);
    if (index === -1) throw new ApiError(404, 'Заявка не найдена.');
    const [deleted] = requests.splice(index, 1);
    const attachments = normalizeRequestAttachments(deleted.attachments);
    const googleDriveCleanup = await deleteRequestAttachmentsFromGoogleDrive(attachments);
    const failedCleanup = googleDriveCleanup.find((cleanup) => ['failed', 'unavailable'].includes(cleanup.status));
    if (failedCleanup) {
      throw new ApiError(503, failedCleanup.reason || 'Google Drive не удалил файл заявки.');
    }
    this.saveJson('requests.json', requests);
    this.audit('request.deleted', {
      requestId: deleted.id,
      number: deleted.number,
      attachments: attachments.length,
      googleDriveCleanupStatuses: googleDriveCleanup.map((cleanup) => cleanup.status),
    }, actor.id);
    return {
      request: hydrateRequest(deleted, this.listUsers()),
      googleDriveCleanup,
    };
  }

  listExpenses(actor) {
    requireSectionAccess(actor, 'expenses');
    const users = this.listUsers();
    const expenses = this.loadJson('expenses.json', []);
    const allowedPointIds = new Set(visibleExpensePointsFor(actor).map((point) => point.id));
    const visible = canManageExpenses(actor)
      ? expenses.filter((expense) => allowedPointIds.has(expense.pointId))
      : expenses.filter((expense) => expense.createdBy === actor.id && allowedPointIds.has(expense.pointId));

    return visible
      .map((expense) => hydrateExpense(expense, users))
      .sort((left, right) => expenseSortTime(right) - expenseSortTime(left));
  }

  async createExpense(actor, input) {
    requireSectionAccess(actor, 'expenses');
    if (!canManageExpenses(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const expense = validateExpenseRequest(input);
    requireExpensePointAccess(actor, expense.pointId);
    const upload = normalizeReceiptUpload(input.receipt);
    const now = new Date().toISOString();
    const receiptContext = {
      pointId: expense.pointId,
      expenseDate: expense.expenseDate,
      createdByName: actor.fullName,
      createdAt: now,
    };
    upload.archiveName = archiveReceiptName(upload, receiptContext);
    const receipt = await this.saveReceiptFile(upload);
    const expenses = this.loadJson('expenses.json', []);
    const record = {
      id: crypto.randomUUID(),
      pointId: expense.pointId,
      expenseDate: expense.expenseDate,
      expenseType: expense.expenseType,
      amount: expense.amount,
      paymentMethod: expense.paymentMethod,
      comment: expense.comment,
      receipt,
      googleDrive: await archiveReceiptToGoogleDrive(upload, {
        pointId: expense.pointId,
        expenseDate: expense.expenseDate,
        createdByName: actor.fullName,
        amount: expense.amount,
        createdAt: now,
      }),
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };

    expenses.push(record);
    this.saveJson('expenses.json', expenses);
    this.audit('expense.created', {
      expenseId: record.id,
      pointId: record.pointId,
      expenseType: record.expenseType,
      amount: record.amount,
      paymentMethod: record.paymentMethod,
      hasComment: Boolean(record.comment),
      receiptId: receipt.id,
      googleDriveStatus: record.googleDrive.status,
    }, actor.id);
    return hydrateExpense(record, this.listUsers());
  }

  async deleteExpense(actor, expenseId) {
    requireSectionAccess(actor, 'expenses');
    if (!canManageExpenses(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const expenses = this.loadJson('expenses.json', []);
    const index = expenses.findIndex((expense) => expense.id === expenseId);
    if (index === -1) {
      throw new ApiError(404, 'Хозрасход не найден.');
    }
    const [deleted] = expenses.splice(index, 1);
    requireExpensePointAccess(actor, deleted.pointId);
    this.saveJson('expenses.json', expenses);
    const googleDriveCleanup = await deleteArchivedReceiptFromGoogleDrive(deleted.googleDrive);
    this.deleteReceiptFile(deleted.receipt);
    this.audit('expense.deleted', {
      expenseId: deleted.id,
      pointId: deleted.pointId,
      amount: deleted.amount,
      receiptId: deleted.receipt?.id || '',
      googleDriveFileId: deleted.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
      googleDriveCleanupReason: googleDriveCleanup.reason || '',
    }, actor.id);
    const hydrated = hydrateExpense(deleted, this.listUsers());
    hydrated.googleDriveCleanup = googleDriveCleanup;
    return hydrated;
  }

  getExpenseByReceiptId(actor, receiptId) {
    return this.listExpenses(actor).find((expense) => expense.receipt?.id === receiptId) || null;
  }

  listDevelopmentProposals(actor) {
    if (!canViewDevelopment(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const proposals = normalizeDevelopmentProposals(this.loadJson('development_proposals.json', []));
    return proposals
      .filter((proposal) => canManageDevelopment(actor) || proposal.createdBy === actor.id)
      .map((proposal) => sanitizeDevelopmentProposal(proposal, actor))
      .sort((left, right) => new Date(right.updatedAt || right.createdAt).getTime() - new Date(left.updatedAt || left.createdAt).getTime());
  }

  createDevelopmentProposal(actor, input) {
    if (!canCreateDevelopmentProposal(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const proposal = validateDevelopmentProposalRequest(input);
    const proposals = normalizeDevelopmentProposals(this.loadJson('development_proposals.json', []));
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      ...proposal,
      status: 'new',
      ownerComment: '',
      codexTask: '',
      attachments: [],
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };
    proposals.push(record);
    this.saveJson('development_proposals.json', proposals);
    this.audit('development_proposal.created', { proposalId: record.id, title: record.title }, actor.id);
    return sanitizeDevelopmentProposal(record, actor);
  }

  updateDevelopmentProposal(actor, proposalId, input) {
    if (!canManageDevelopment(actor)) {
      throw new ApiError(403, 'Только владелец может менять статус и ТЗ предложения.');
    }
    const proposals = normalizeDevelopmentProposals(this.loadJson('development_proposals.json', []));
    const target = proposals.find((proposal) => proposal.id === proposalId);
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    const patch = validateDevelopmentReviewPatch(input, target.status);
    Object.assign(target, patch, {
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    this.saveJson('development_proposals.json', proposals);
    this.audit('development_proposal.reviewed', {
      proposalId: target.id,
      status: target.status,
      hasCodexTask: Boolean(target.codexTask),
    }, actor.id);
    return sanitizeDevelopmentProposal(target, actor);
  }

  async deleteDevelopmentProposal(actor, proposalId) {
    const proposals = normalizeDevelopmentProposals(this.loadJson('development_proposals.json', []));
    const index = proposals.findIndex((proposal) => proposal.id === proposalId);
    const target = proposals[index];
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    assertCanDeleteDevelopmentProposal(actor, target);
    const attachments = normalizeDevelopmentAttachments(target.attachments);
    const googleDriveCleanup = await deleteDevelopmentAttachmentsFromGoogleDrive(attachments);
    const failedCleanup = googleDriveCleanup.find((cleanup) => ['failed', 'unavailable'].includes(cleanup.status));
    if (failedCleanup) {
      throw new ApiError(503, failedCleanup.reason || 'Google Drive не удалил файл предложения.');
    }
    proposals.splice(index, 1);
    this.saveJson('development_proposals.json', proposals);
    this.audit('development_proposal.deleted', {
      proposalId: target.id,
      title: target.title,
      attachments: attachments.length,
      googleDriveCleanupStatuses: googleDriveCleanup.map((cleanup) => cleanup.status),
    }, actor.id);
    return {
      proposal: sanitizeDevelopmentProposal(target, actor),
      googleDriveCleanup,
    };
  }

  async addDevelopmentAttachment(actor, proposalId, input) {
    const proposals = normalizeDevelopmentProposals(this.loadJson('development_proposals.json', []));
    const target = proposals.find((proposal) => proposal.id === proposalId);
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    assertCanModifyDevelopmentAttachments(actor, target);
    const upload = normalizeDevelopmentAttachmentUpload(input.file);
    upload.archiveName = developmentAttachmentArchiveName(upload);
    const googleDrive = await archiveDevelopmentAttachmentToGoogleDrive(upload, target);
    const attachment = {
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      storedFile: googleDrive.status === 'uploaded' ? null : developmentStoredAttachmentFile(upload),
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    };
    target.attachments = [...normalizeDevelopmentAttachments(target.attachments), attachment];
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    this.saveJson('development_proposals.json', proposals);
    this.audit('development_attachment.created', {
      proposalId: target.id,
      attachmentId: attachment.id,
      googleDriveFileId: googleDrive.fileId || '',
      googleDriveStatus: googleDrive.status,
      storedFallback: googleDrive.status !== 'uploaded',
    }, actor.id);
    return {
      proposal: sanitizeDevelopmentProposal(target, actor),
      attachment: sanitizeDevelopmentAttachment(attachment, target.id),
    };
  }

  getDevelopmentAttachmentFile(actor, proposalId, attachmentId) {
    const proposals = normalizeDevelopmentProposals(this.loadJson('development_proposals.json', []));
    const target = proposals.find((proposal) => proposal.id === proposalId);
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    assertCanViewDevelopmentProposal(actor, target);
    return developmentAttachmentFileFromProposals(proposals, proposalId, attachmentId);
  }

  async deleteDevelopmentAttachment(actor, proposalId, attachmentId) {
    const proposals = normalizeDevelopmentProposals(this.loadJson('development_proposals.json', []));
    const target = proposals.find((proposal) => proposal.id === proposalId);
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    assertCanModifyDevelopmentAttachments(actor, target);
    const attachments = normalizeDevelopmentAttachments(target.attachments);
    const attachment = attachments.find((item) => item.id === attachmentId);
    if (!attachment) throw new ApiError(404, 'Файл не найден.');
    const googleDriveCleanup = await deleteArchivedDevelopmentAttachmentFromGoogleDrive(attachment.googleDrive);
    if (['failed', 'unavailable'].includes(googleDriveCleanup.status)) {
      throw new ApiError(503, googleDriveCleanup.reason || 'Google Drive не удалил файл.');
    }
    target.attachments = attachments.filter((item) => item.id !== attachmentId);
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    this.saveJson('development_proposals.json', proposals);
    this.audit('development_attachment.deleted', {
      proposalId: target.id,
      attachmentId: attachment.id,
      googleDriveFileId: attachment.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
    }, actor.id);
    return {
      proposal: sanitizeDevelopmentProposal(target, actor),
      attachment: sanitizeDevelopmentAttachment(attachment, target.id),
      googleDriveCleanup,
    };
  }

  listClaims(actor) {
    requireSectionAccess(actor, 'claims');
    const users = this.listUsers();
    const claims = normalizeClaims(this.loadJson('claims.json', []));
    const allowedPointIds = new Set(visibleClaimPointsFor(actor).map((point) => point.id));
    const visible = canManageClaims(actor)
      ? claims.filter((claim) => allowedPointIds.has(claim.pointId))
      : claims.filter((claim) => allowedPointIds.has(claim.pointId));

    return visible
      .map((claim) => hydrateClaim(claim, users, actor))
      .sort((left, right) => claimSortTime(right) - claimSortTime(left));
  }

  async createClaim(actor, input) {
    requireSectionAccess(actor, 'claims');
    if (!canManageClaims(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const users = this.listUsers();
    const companies = normalizeCompanies(this.loadJson('companies.json', []));
    const claim = validateClaimRequest(input, users, companies);
    requireClaimPointAccess(actor, claim.pointId);
    const claims = normalizeClaims(this.loadJson('claims.json', []));
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      ...claim,
      attachments: [],
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };
    record.attachments = await createClaimAttachments(actor, record, input.attachments);

    claims.push(record);
    this.saveJson('claims.json', claims);
    this.audit('claim.created', {
      claimId: record.id,
      pointId: record.pointId,
      date: record.date,
      resolutionDate: record.resolutionDate,
      amount: record.amount,
      status: record.status,
      guiltyEmployeeId: record.guiltyEmployeeId,
      attachments: record.attachments.length,
      googleDriveStatuses: record.attachments.map((attachment) => attachment.googleDrive?.status || 'unknown'),
    }, actor.id);
    return hydrateClaim(record, users, actor);
  }

  updateClaim(actor, claimId, input) {
    requireSectionAccess(actor, 'claims');
    if (!canManageClaims(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const users = this.listUsers();
    const claims = normalizeClaims(this.loadJson('claims.json', []));
    const index = claims.findIndex((claim) => claim.id === claimId);
    if (index === -1) {
      throw new ApiError(404, 'Претензия не найдена.');
    }
    const current = claims[index];
    requireClaimPointAccess(actor, current.pointId);
    const companies = normalizeCompanies(this.loadJson('companies.json', []));
    const patch = validateClaimRequest(input, users, companies);
    requireClaimPointAccess(actor, patch.pointId);
    const updated = {
      ...current,
      ...patch,
      attachments: normalizeClaimAttachments(current.attachments),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    };
    claims[index] = updated;
    this.saveJson('claims.json', claims);
    this.audit('claim.updated', {
      claimId: updated.id,
      pointId: updated.pointId,
      date: updated.date,
      resolutionDate: updated.resolutionDate,
      amount: updated.amount,
      status: updated.status,
      guiltyEmployeeId: updated.guiltyEmployeeId,
    }, actor.id);
    return hydrateClaim(updated, users, actor);
  }

  async deleteClaim(actor, claimId) {
    requireSectionAccess(actor, 'claims');
    if (!canManageClaims(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const claims = normalizeClaims(this.loadJson('claims.json', []));
    const index = claims.findIndex((claim) => claim.id === claimId);
    if (index === -1) {
      throw new ApiError(404, 'Претензия не найдена.');
    }
    const [deleted] = claims.splice(index, 1);
    requireClaimPointAccess(actor, deleted.pointId);
    const googleDriveCleanup = await deleteClaimAttachmentsFromGoogleDrive(deleted.attachments);
    this.saveJson('claims.json', claims);
    this.audit('claim.deleted', {
      claimId: deleted.id,
      pointId: deleted.pointId,
      date: deleted.date,
      resolutionDate: deleted.resolutionDate,
      amount: deleted.amount,
      status: deleted.status,
      guiltyEmployeeId: deleted.guiltyEmployeeId,
      googleDriveCleanup,
    }, actor.id);
    const result = hydrateClaim(deleted, this.listUsers(), actor);
    result.googleDriveCleanup = googleDriveCleanup;
    return result;
  }

  getClaimAttachmentFile(actor, claimId, attachmentId) {
    requireSectionAccess(actor, 'claims');
    const claims = normalizeClaims(this.loadJson('claims.json', []));
    const target = claims.find((claim) => claim.id === claimId);
    if (!target) throw new ApiError(404, 'Претензия не найдена.');
    requireClaimPointAccess(actor, target.pointId);
    return claimAttachmentFileFromClaim(target, attachmentId);
  }

  async saveReceiptFile(upload) {
    const storageFileName = upload.archiveName || `${upload.id}.${upload.extension}`;
    const receiptsDir = path.join(this.dataDir, 'receipts');
    fs.mkdirSync(receiptsDir, { recursive: true });
    const target = path.join(receiptsDir, storageFileName);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, upload.buffer);
    fs.renameSync(tmp, target);
    return {
      id: upload.id,
      fileName: storageFileName,
      storageFileName,
      mimeType: upload.mimeType,
      size: upload.size,
      storage: 'file',
      url: `/api/receipts/${upload.id}`,
    };
  }

  async readReceiptFile(receipt) {
    const storageFileName = normalizeText(receipt?.storageFileName);
    if (!storageFileName || storageFileName.includes('..') || storageFileName.includes('/') || storageFileName.includes('\\')) {
      throw new ApiError(404, 'Чек не найден.');
    }
    const filePath = path.join(this.dataDir, 'receipts', storageFileName);
    if (!fs.existsSync(filePath)) {
      throw new ApiError(404, 'Файл чека недоступен.');
    }
    return {
      buffer: fs.readFileSync(filePath),
      mimeType: receipt.mimeType || 'application/octet-stream',
      fileName: receipt.fileName || storageFileName,
    };
  }

  deleteReceiptFile(receipt) {
    const storageFileName = normalizeText(receipt?.storageFileName);
    if (!storageFileName || storageFileName.includes('..') || storageFileName.includes('/') || storageFileName.includes('\\')) {
      return;
    }
    try {
      fs.unlinkSync(path.join(this.dataDir, 'receipts', storageFileName));
    } catch {
      // Receipt cleanup is best effort; deleting the expense record is the source of truth.
    }
  }

  listRetailPoints(actor) {
    requireSectionAccess(actor, 'points');
    const users = this.listUsers();
    const rawPoints = this.loadJson('retail_points.json', []);
    const seeded = mergeRetailPointSeeds(rawPoints);
    if (seeded.changed || retailPointProfitDistributionDefaultsMissing(rawPoints) || retailPointCostDefaultsMissing(rawPoints)) {
      this.saveRetailPoints(seeded.points);
      if (retailPointCostDefaultsMissing(rawPoints)) this.audit('retail_point.cost_history_initialized', { count: rawPoints.length }, actor.id);
    }
    const points = seeded.points;
    syncRuntimePoints(points);
    return points
      .map((point) => hydrateRetailPoint(point, users))
      .sort((left, right) => left.name.localeCompare(right.name, 'ru'));
  }

  saveRetailPoints(points) {
    const normalized = normalizeRetailPoints(points, { includeDefaults: false });
    syncRuntimePoints(normalizeRetailPoints(normalized));
    this.saveJson('retail_points.json', normalized);
  }

  createRetailPoint(actor, input) {
    if (!canManageRetailPoints(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const users = this.listUsers();
    const points = normalizeRetailPoints(this.loadJson('retail_points.json', []));
    const point = { ...validateRetailPointRecord(input, users), ...retailPointCostsForCreate(input, actor) };
    const duplicate = points.find((item) => item.name.toLowerCase() === point.name.toLowerCase());
    if (duplicate) {
      throw new ApiError(409, 'Торговая точка с таким названием уже есть.');
    }
    const now = new Date().toISOString();
    const record = {
      id: `retail_${crypto.randomUUID()}`,
      ...point,
      documents: [],
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };
    points.push(record);
    this.saveRetailPoints(points);
    this.audit('retail_point.created', { pointId: record.id, name: record.name }, actor.id);
    return hydrateRetailPoint(record, users);
  }

  updateRetailPoint(actor, pointId, patch) {
    if (!canManageRetailPoints(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const users = this.listUsers();
    const points = normalizeRetailPoints(this.loadJson('retail_points.json', []));
    const target = points.find((point) => point.id === pointId);
    if (!target) {
      throw new ApiError(404, 'Торговая точка не найдена.');
    }
    const next = { ...validateRetailPointRecord({ ...target, ...patch }, users), ...retailPointCostsForUpdate(target, patch, actor) };
    const duplicate = points.find((point) => point.id !== pointId && point.name.toLowerCase() === next.name.toLowerCase());
    if (duplicate) {
      throw new ApiError(409, 'Торговая точка с таким названием уже есть.');
    }
    Object.assign(target, next, {
      documents: normalizeRetailPointDocuments(target.documents),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    this.saveRetailPoints(points);
    this.audit('retail_point.updated', { pointId: target.id, name: target.name, costChanges: retailPointCostChanges(patch) }, actor.id);
    return hydrateRetailPoint(target, users);
  }

  async addRetailPointDocument(actor, pointId, input) {
    if (!canManageRetailPoints(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const points = normalizeRetailPoints(this.loadJson('retail_points.json', []));
    const users = this.listUsers();
    const target = points.find((point) => point.id === pointId);
    if (!target) {
      throw new ApiError(404, 'Торговая точка не найдена.');
    }
    const upload = normalizeRetailPointDocumentUpload(input.file);
    upload.archiveName = retailPointDocumentArchiveName(upload);
    const googleDrive = await archiveRetailPointDocumentToGoogleDrive(upload, target);
    if (googleDrive.status !== 'uploaded') {
      throw new ApiError(503, googleDrive.reason || 'Google Drive недоступен.');
    }
    const document = {
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    };
    target.documents = [...normalizeRetailPointDocuments(target.documents), document];
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    this.saveRetailPoints(points);
    this.audit('retail_point_document.created', {
      pointId: target.id,
      documentId: document.id,
      googleDriveFileId: googleDrive.fileId || '',
    }, actor.id);
    return {
      point: hydrateRetailPoint(target, users),
      document: sanitizeRetailPointDocument(document),
    };
  }

  async deleteRetailPointDocument(actor, pointId, documentId) {
    if (!canManageRetailPoints(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const points = normalizeRetailPoints(this.loadJson('retail_points.json', []));
    const users = this.listUsers();
    const target = points.find((point) => point.id === pointId);
    if (!target) {
      throw new ApiError(404, 'Торговая точка не найдена.');
    }
    const documents = normalizeRetailPointDocuments(target.documents);
    const document = documents.find((item) => item.id === documentId);
    if (!document) {
      throw new ApiError(404, 'Документ не найден.');
    }
    const googleDriveCleanup = await deleteArchivedRetailPointDocumentFromGoogleDrive(document.googleDrive);
    if (['failed', 'unavailable'].includes(googleDriveCleanup.status)) {
      throw new ApiError(503, googleDriveCleanup.reason || 'Google Drive не удалил документ.');
    }
    target.documents = documents.filter((item) => item.id !== documentId);
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    this.saveRetailPoints(points);
    this.audit('retail_point_document.deleted', {
      pointId: target.id,
      documentId: document.id,
      googleDriveFileId: document.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
    }, actor.id);
    return {
      point: hydrateRetailPoint(target, users),
      document: sanitizeRetailPointDocument(document),
      googleDriveCleanup,
    };
  }

  listCompanies(actor) {
    requireSectionAccess(actor, 'companies');
    const rawCompanies = this.loadJson('companies.json', []);
    const companies = normalizeCompanies(rawCompanies);
    if (companyTaxDefaultsMissing(rawCompanies)) {
      this.saveCompanies(companies);
    }
    return visibleCompaniesForActor(actor, companies)
      .map(hydrateCompany)
      .sort((left, right) => (left.shortName || left.name).localeCompare(right.shortName || right.name, 'ru'));
  }

  saveCompanies(companies) {
    this.saveJson('companies.json', normalizeCompanies(companies, { includeDefaults: false }));
  }

  createCompany(actor, input) {
    if (!canManageCompanies(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const companies = normalizeCompanies(this.loadJson('companies.json', []));
    const company = validateCompanyRecord(input);
    assertCanAssignCompanyPoints(actor, company.pointIds);
    assertUniqueCompanyPointAssignments(companies, company);
    const duplicate = companies.find((item) => companyDuplicateMatches(item, company));
    if (duplicate) {
      throw new ApiError(409, 'Компания с такими реквизитами уже есть.');
    }
    const now = new Date().toISOString();
    const record = {
      id: `company_${crypto.randomUUID()}`,
      ...company,
      documents: [],
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };
    companies.push(record);
    this.saveCompanies(companies);
    this.audit('company.created', { companyId: record.id, shortName: record.shortName }, actor.id);
    return hydrateCompany(record);
  }

  updateCompany(actor, companyId, patch) {
    if (!canManageCompanies(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const companies = normalizeCompanies(this.loadJson('companies.json', []));
    const target = companies.find((company) => company.id === companyId);
    if (!target) {
      throw new ApiError(404, 'Компания не найдена.');
    }
    assertCanViewCompany(actor, target);
    const next = validateCompanyRecord({ ...target, ...patch });
    assertCanAssignCompanyPoints(actor, next.pointIds);
    assertUniqueCompanyPointAssignments(companies, next, companyId);
    const duplicate = companies.find((company) => company.id !== companyId && companyDuplicateMatches(company, next));
    if (duplicate) {
      throw new ApiError(409, 'Компания с такими реквизитами уже есть.');
    }
    Object.assign(target, next, {
      documents: normalizeCompanyDocuments(target.documents),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    this.saveCompanies(companies);
    this.audit('company.updated', { companyId: target.id, shortName: target.shortName }, actor.id);
    return hydrateCompany(target);
  }

  async addCompanyDocument(actor, companyId, input) {
    if (!canManageCompanies(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const companies = normalizeCompanies(this.loadJson('companies.json', []));
    const target = companies.find((company) => company.id === companyId);
    if (!target) {
      throw new ApiError(404, 'Компания не найдена.');
    }
    assertCanViewCompany(actor, target);
    const upload = normalizeCompanyDocumentUpload(input.file);
    upload.archiveName = companyDocumentArchiveName(upload);
    const googleDrive = await archiveCompanyDocumentToGoogleDrive(upload, target);
    if (googleDrive.status !== 'uploaded') {
      throw new ApiError(503, googleDrive.reason || 'Google Drive недоступен.');
    }
    const document = {
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    };
    target.documents = [...normalizeCompanyDocuments(target.documents), document];
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    this.saveCompanies(companies);
    this.audit('company_document.created', {
      companyId: target.id,
      documentId: document.id,
      googleDriveFileId: googleDrive.fileId || '',
    }, actor.id);
    return {
      company: hydrateCompany(target),
      document: sanitizeCompanyDocument(document),
    };
  }

  async deleteCompanyDocument(actor, companyId, documentId) {
    if (!canManageCompanies(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const companies = normalizeCompanies(this.loadJson('companies.json', []));
    const target = companies.find((company) => company.id === companyId);
    if (!target) {
      throw new ApiError(404, 'Компания не найдена.');
    }
    assertCanViewCompany(actor, target);
    const documents = normalizeCompanyDocuments(target.documents);
    const document = documents.find((item) => item.id === documentId);
    if (!document) {
      throw new ApiError(404, 'Документ не найден.');
    }
    const googleDriveCleanup = await deleteArchivedCompanyDocumentFromGoogleDrive(document.googleDrive);
    if (['failed', 'unavailable'].includes(googleDriveCleanup.status)) {
      throw new ApiError(503, googleDriveCleanup.reason || 'Google Drive не удалил документ.');
    }
    target.documents = documents.filter((item) => item.id !== documentId);
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    this.saveCompanies(companies);
    this.audit('company_document.deleted', {
      companyId: target.id,
      documentId: document.id,
      googleDriveFileId: document.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
    }, actor.id);
    return {
      company: hydrateCompany(target),
      document: sanitizeCompanyDocument(document),
      googleDriveCleanup,
    };
  }

  readAudit(limit = 40) {
    const logPath = this.path('audit.log');
    if (!fs.existsSync(logPath)) return [];
    const raw = fs.readFileSync(logPath, 'utf8');
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-limit)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return { at: null, action: 'audit.parse_failed', details: { line } };
        }
      })
      .reverse();
  }

  storageStatus() {
    return this.storageWarning || {
      persistent: true,
      fallback: null,
      message: null,
    };
  }
}

class SupabaseStore {
  constructor({ strict = process.env.SUPABASE_REQUIRED === 'true' } = {}) {
    this.strict = strict;
    this.url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    this.key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || '';
    this.dataDir = null;
    this.fallbackStore = strict ? null : new Store(process.env.SUPABASE_FALLBACK_DATA_DIR
      ? path.resolve(process.env.SUPABASE_FALLBACK_DATA_DIR)
      : path.join(os.tmpdir(), 'crmzona-supabase-fallback'));
    this.fallbackReason = '';
    this.lastRecoveryAttemptAt = 0;
    this.storageWarning = {
      persistent: true,
      fallback: 'supabase',
      message: 'Используется Supabase/Postgres хранилище.',
      dataDir: 'supabase:app_kv',
      url: this.url,
    };

    if (!this.url || !this.key) {
      throw new Error('Для Supabase нужны SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY.');
    }
  }

  async loadJson(fileName, fallback) {
    if (this.fallbackReason && !(await this.tryRecoverSupabase())) {
      return this.fallbackStore.loadJson(fileName, fallback);
    }

    try {
      const response = await this.supabaseFetch(
        `/rest/v1/app_kv?key=eq.${encodeURIComponent(fileName)}&select=value`,
      );
      const rows = await response.json();
      if (!Array.isArray(rows) || rows.length === 0) {
        return cloneJson(fallback);
      }
      return rows[0].value === null || rows[0].value === undefined
        ? cloneJson(fallback)
        : cloneJson(rows[0].value);
    } catch (error) {
      this.activateSupabaseFallback(error);
      return this.fallbackStore.loadJson(fileName, fallback);
    }
  }

  async saveJson(fileName, data) {
    if (this.fallbackReason && !(await this.tryRecoverSupabase())) {
      this.fallbackStore.saveJson(fileName, data);
      return;
    }

    try {
      await this.supabaseFetch('/rest/v1/app_kv?on_conflict=key', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          key: fileName,
          value: data,
          updated_at: new Date().toISOString(),
        }),
      });
    } catch (error) {
      this.activateSupabaseFallback(error);
      this.fallbackStore.saveJson(fileName, data);
    }
  }

  async supabaseFetch(pathname, options = {}) {
    let response;
    try {
      response = await fetch(`${this.url}${pathname}`, {
        method: options.method || 'GET',
        headers: {
          apikey: this.key,
          Authorization: `Bearer ${this.key}`,
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
        body: options.body,
        signal: this.strict ? AbortSignal.timeout(15000) : undefined,
      });
    } catch (error) {
      throw new ApiError(500, `Supabase недоступен: ${error.message}`);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new ApiError(500, `Supabase недоступен или не настроен: ${text || response.statusText}`);
    }
    if (this.strict) {
      this.storageWarning = {
        persistent: true, fallback: 'supabase', dataDir: 'supabase:app_kv',
        message: 'Используется Supabase/Postgres хранилище.', url: this.url,
      };
    }
    return response;
  }

  activateSupabaseFallback(error) {
    if (this.strict) {
      this.storageWarning = {
        persistent: false, fallback: 'disabled', dataDir: 'supabase:app_kv', url: this.url,
        message: 'Нет подтверждения операции от Supabase. Временное хранилище отключено. Проверьте данные после восстановления связи перед повторным сохранением.',
      };
      console.error(JSON.stringify({ event: 'storage.unavailable', at: new Date().toISOString() }));
      throw new ApiError(503, this.storageWarning.message);
    }
    if (this.fallbackReason) return;
    this.fallbackReason = error?.message || 'Supabase request failed';
    this.storageWarning = {
      ...this.fallbackStore.storageStatus(),
      persistent: false,
      fallback: 'supabase-unavailable',
      message: `Supabase недоступен: ${this.fallbackReason}. Данные временно сохраняются в хранилище Vercel до восстановления Supabase.`,
      dataDir: this.fallbackStore.dataDir,
      url: this.url,
    };
  }

  async tryRecoverSupabase() {
    if (!this.fallbackReason) return true;
    const now = Date.now();
    if (now - this.lastRecoveryAttemptAt < 10 * 1000) return false;
    this.lastRecoveryAttemptAt = now;

    try {
      await this.supabaseFetch('/rest/v1/app_kv?key=eq.healthcheck.json&select=value');
      this.fallbackReason = '';
      this.storageWarning = {
        persistent: true,
        fallback: 'supabase',
        message: 'Используется Supabase/Postgres хранилище.',
        dataDir: 'supabase:app_kv',
        url: this.url,
      };
      return true;
    } catch {
      return false;
    }
  }

  async audit(action, details = {}, actorId = null) {
    try {
      const events = await this.loadJson('audit.json', []);
      events.push({
        at: new Date().toISOString(),
        action,
        actorId,
        details: scrubForLog(details),
      });
      await this.saveJson('audit.json', events.slice(-1000));
    } catch {
      // Logging must not break the request path.
    }
  }

  async listUsers() {
    return this.loadJson('users.json', []);
  }

  async saveUsers(users) {
    await this.saveJson('users.json', users);
  }

  async getUserById(id) {
    const users = await this.listUsers();
    return users.find((user) => user.id === id) || null;
  }

  async getUserByEmail(email) {
    const users = await this.listUsers();
    const normalized = normalizeEmail(email);
    return users.find((user) => user.email === normalized) || null;
  }

  async getUserByPhone(phone) {
    const users = await this.listUsers();
    const normalized = safeNormalizeRussianPhone(phone);
    if (!normalized) return null;
    return users.find((user) => safeNormalizeRussianPhone(user.phone) === normalized) || null;
  }

  async createUser({
    fullName,
    lastName = '',
    firstName = '',
    middleName = '',
    phone,
    email,
    password,
    role: requestedRole = null,
    allowedSections = [],
    allowedPoints = [],
    allowedReports = null,
    position = '',
    officialSalary = '',
    unofficialSalary = '',
    hireDate = '',
    officialEmployment = false,
    premiumEnabled = false,
    premiumAmount = '',
    premiumStartDate = '',
    premiumHistory = null,
    allowInitialOwner = true,
  }) {
    const users = await this.listUsers();
    const nameParts = normalizeNameParts({ fullName, lastName, firstName, middleName });
    const normalizedPhone = normalizeRussianPhone(phone);
    const normalizedEmail = normalizeEmail(email);

    if (users.some((user) => user.email === normalizedEmail)) {
      throw new ApiError(409, 'Пользователь с таким email уже зарегистрирован.');
    }
    if (users.some((user) => safeNormalizeRussianPhone(user.phone) === normalizedPhone)) {
      throw new ApiError(409, 'Пользователь с таким телефоном уже зарегистрирован.');
    }

    const role = allowInitialOwner && users.length === 0
      ? 'owner'
      : normalizeAccountRole(requestedRole || 'employee');
    const premium = normalizePremiumFields({ premiumEnabled, premiumAmount, premiumStartDate });
    const normalizedPremiumHistory = Array.isArray(premiumHistory)
      ? normalizePremiumHistory(premiumHistory, { strict: true })
      : premiumHistoryFromFields(premium);
    const currentPremium = Array.isArray(premiumHistory)
      ? premiumFieldsFromHistory(normalizedPremiumHistory)
      : premium;
    const now = new Date().toISOString();
    const user = {
      id: crypto.randomUUID(),
      fullName: nameParts.fullName,
      lastName: nameParts.lastName,
      firstName: nameParts.firstName,
      middleName: nameParts.middleName,
      phone: normalizedPhone,
      email: normalizedEmail,
      position: normalizeText(position),
      officialSalary: normalizeOptionalNumber(officialSalary, 'Оф. оклад'),
      unofficialSalary: isEmployeeLikeRole(role) ? '' : normalizeOptionalNumber(unofficialSalary, 'Неоф. оклад'),
      hireDate: normalizeDateInput(hireDate),
      officialEmployment: Boolean(officialEmployment),
      premiumEnabled: currentPremium.premiumEnabled,
      premiumAmount: currentPremium.premiumAmount,
      premiumStartDate: currentPremium.premiumStartDate,
      premiumHistory: normalizedPremiumHistory,
      employeeDocuments: [],
      role,
      allowedSections: role === 'owner' ? allSectionIds() : normalizeAllowedSections(allowedSections),
      allowedPoints: normalizeAllowedPointsForRole(role, allowedPoints),
      allowedReports: normalizeAllowedReportsForRole(role, role === 'owner' ? allSectionIds() : allowedSections, allowedReports),
      reportAccessDefaultsVersion: REPORT_ACCESS_DEFAULTS_VERSION,
      password: hashPassword(password),
      createdAt: now,
      updatedAt: now,
      archivedAt: '',
      archivedBy: '',
    };

    assertUniqueAdminPointAssignments(users, user);
    users.push(user);
    await this.saveUsers(users);
    await this.audit('user.registered', { userId: user.id, email: normalizedEmail, role });
    return sanitizeUser(user);
  }

  async updateUser(actor, userId, patch) {
    const users = await this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) throw new ApiError(404, 'Пользователь не найден.');
    if (target.role === 'owner' && target.id !== actor.id) {
      throw new ApiError(403, 'Карточку владельца нельзя менять из справочника сотрудников.');
    }

    const patchHasPremiumHistory = Object.prototype.hasOwnProperty.call(patch, 'premiumHistory');
    const patchHasSeparateName = ['lastName', 'firstName', 'middleName'].some((field) => (
      Object.prototype.hasOwnProperty.call(patch, field)
    ));
    const employee = validateEmployeeRecord({
      fullName: patchHasSeparateName && !Object.prototype.hasOwnProperty.call(patch, 'fullName')
        ? ''
        : patch.fullName ?? target.fullName,
      lastName: patchHasSeparateName ? patch.lastName ?? target.lastName : '',
      firstName: patchHasSeparateName ? patch.firstName ?? target.firstName : '',
      middleName: patchHasSeparateName ? patch.middleName ?? target.middleName : '',
      phone: patch.phone ?? target.phone,
      email: patch.email ?? target.email,
      position: patch.position ?? target.position,
      employmentDetails: patch.employmentDetails ?? target.employmentDetails,
      officialSalary: patch.officialSalary ?? target.officialSalary ?? '',
      unofficialSalary: patch.unofficialSalary ?? target.unofficialSalary ?? '',
      hireDate: patch.hireDate ?? target.hireDate,
      officialEmployment: patch.officialEmployment ?? target.officialEmployment,
      premiumEnabled: patch.premiumEnabled ?? target.premiumEnabled ?? false,
      premiumAmount: patch.premiumAmount ?? target.premiumAmount ?? '',
      premiumStartDate: patch.premiumStartDate ?? target.premiumStartDate ?? '',
      role: actor.role === 'owner' ? patch.role ?? target.role : target.role,
      allowedSections: patch.allowedSections ?? target.allowedSections ?? [],
      allowedPoints: patch.allowedPoints ?? target.allowedPoints ?? [],
      allowedReports: patch.allowedReports ?? target.allowedReports ?? effectiveAllowedReports(target),
      ...(patchHasPremiumHistory ? { premiumHistory: patch.premiumHistory } : {}),
    }, { allowOwner: target.role === 'owner' });
    const normalizedEmail = normalizeEmail(employee.email);
    const duplicate = users.find((user) => user.id !== userId && user.email === normalizedEmail);
    if (duplicate) throw new ApiError(409, 'Пользователь с таким email уже зарегистрирован.');
    const duplicatePhone = users.find((user) => (
      user.id !== userId && safeNormalizeRussianPhone(user.phone) === employee.phone
    ));
    if (duplicatePhone) throw new ApiError(409, 'Пользователь с таким телефоном уже зарегистрирован.');

    if (target.role === 'owner' && employee.role !== 'owner') {
      const ownerCount = users.filter((user) => user.role === 'owner').length;
      if (ownerCount <= 1) throw new ApiError(400, 'Нельзя убрать последнего владельца.');
    }
    const scopedEmployee = scopeEmployeeAccessForActor(actor, employee, target);
    assertCanGrantAccess(actor, scopedEmployee, target);
    assertUniqueAdminPointAssignments(users, {
      ...target,
      role: scopedEmployee.role,
      allowedPoints: scopedEmployee.allowedPoints,
    });

    Object.assign(target, {
      fullName: scopedEmployee.fullName,
      lastName: scopedEmployee.lastName,
      firstName: scopedEmployee.firstName,
      middleName: scopedEmployee.middleName,
      phone: scopedEmployee.phone,
      email: normalizedEmail,
      position: scopedEmployee.position,
      employmentDetails: scopedEmployee.employmentDetails,
      printFormsAccessConfigured: target.printFormsAccessConfigured || (actor.role === 'owner' && Object.hasOwn(patch, 'allowedSections')),
      surveillanceAccessConfigured: target.surveillanceAccessConfigured || (actor.role === 'owner' && Object.hasOwn(patch, 'allowedSections')),
      officialSalary: scopedEmployee.officialSalary,
      unofficialSalary: scopedEmployee.unofficialSalary,
      hireDate: scopedEmployee.hireDate,
      officialEmployment: scopedEmployee.officialEmployment,
      premiumEnabled: scopedEmployee.premiumEnabled,
      premiumAmount: scopedEmployee.premiumAmount,
      premiumStartDate: scopedEmployee.premiumStartDate,
      premiumHistory: scopedEmployee.premiumHistoryMode === 'replace'
        ? scopedEmployee.premiumHistory
        : mergePremiumHistory(target.premiumHistory, scopedEmployee),
      role: scopedEmployee.role,
      allowedSections: scopedEmployee.allowedSections,
      allowedPoints: scopedEmployee.allowedPoints,
      allowedReports: scopedEmployee.allowedReports,
      reportAccessDefaultsVersion: REPORT_ACCESS_DEFAULTS_VERSION,
      updatedAt: new Date().toISOString(),
    });
    await this.saveUsers(users);
    await this.audit('user.updated', { userId }, actor.id);
    return sanitizeUser(target);
  }

  async addEmployeeDocument(actor, userId, input) {
    if (!canManageUsers(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const users = await this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) throw new ApiError(404, 'Пользователь не найден.');
    if (target.role === 'owner') {
      throw new ApiError(403, 'Документы владельца нельзя менять из справочника сотрудников.');
    }

    const documentType = normalizeEmployeeDocumentType(input.documentType);
    const upload = normalizeEmployeeDocumentUpload(input.file);
    upload.archiveName = employeeDocumentArchiveName(upload, target, documentType);
    const googleDrive = await archiveEmployeeDocumentToGoogleDrive(upload, target, documentType);

    const document = {
      id: upload.id,
      type: documentType.value,
      typeLabel: documentType.label,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      storedFile: googleDrive.status === 'uploaded' ? null : employeeStoredDocumentFile(upload),
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    };
    target.employeeDocuments = [...normalizeEmployeeDocuments(target.employeeDocuments), document];
    target.updatedAt = new Date().toISOString();
    await this.saveUsers(users);
    await this.audit('employee_document.created', {
      userId: target.id,
      documentId: document.id,
      type: document.type,
      googleDriveFileId: googleDrive.fileId || '',
      googleDriveStatus: googleDrive.status,
      storedFallback: googleDrive.status !== 'uploaded',
    }, actor.id);
    return {
      user: sanitizeUser(target),
      document: sanitizeEmployeeDocument(document, target.id),
    };
  }

  async getEmployeeDocumentFile(actor, userId, documentId) {
    if (!canManageUsers(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const users = await this.listUsers();
    return employeeDocumentFileFromUsers(users, userId, documentId);
  }

  async deleteEmployeeDocument(actor, userId, documentId) {
    if (!canManageUsers(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const users = await this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) throw new ApiError(404, 'Пользователь не найден.');
    const documents = normalizeEmployeeDocuments(target.employeeDocuments);
    const document = documents.find((item) => item.id === documentId);
    if (!document) throw new ApiError(404, 'Документ не найден.');

    const googleDriveCleanup = await deleteArchivedEmployeeDocumentFromGoogleDrive(document.googleDrive);
    if (['failed', 'unavailable'].includes(googleDriveCleanup.status)) {
      throw new ApiError(503, googleDriveCleanup.reason || 'Google Drive не удалил документ.');
    }

    target.employeeDocuments = documents.filter((item) => item.id !== documentId);
    target.updatedAt = new Date().toISOString();
    await this.saveUsers(users);
    await this.audit('employee_document.deleted', {
      userId: target.id,
      documentId: document.id,
      type: document.type,
      googleDriveFileId: document.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
    }, actor.id);
    return {
      user: sanitizeUser(target),
      document: sanitizeEmployeeDocument(document),
      googleDriveCleanup,
    };
  }

  async deleteUser(actor, userId) {
    const users = await this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) throw new ApiError(404, 'Пользователь не найден.');
    if (target.id === actor.id) throw new ApiError(400, 'Нельзя удалить свою учетную запись.');
    if (target.role === 'owner') throw new ApiError(400, 'Владельца нельзя удалить из справочника сотрудников.');

    await this.saveUsers(users.filter((user) => user.id !== userId));
    await this.deleteUserSessions(userId);
    await this.removeUserFromSchedules(userId);
    await this.audit('user.deleted', { userId, email: target.email }, actor.id);
    return sanitizeUser(target);
  }

  async deleteUserSessions(userId) {
    const sessions = await this.loadJson('sessions.json', {});
    let changed = false;
    for (const [sid, session] of Object.entries(sessions)) {
      if (session.userId === userId) {
        delete sessions[sid];
        changed = true;
      }
    }
    if (changed) await this.saveJson('sessions.json', sessions);
  }

  async removeUserFromSchedules(userId) {
    const schedules = await this.loadJson('schedules.json', {});
    let changed = false;
    for (const schedule of Object.values(schedules)) {
      if (!Array.isArray(schedule.rows)) continue;
      const nextRows = schedule.rows.filter((row) => row.employeeId !== userId);
      if (nextRows.length !== schedule.rows.length) {
        schedule.rows = nextRows;
        schedule.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) await this.saveJson('schedules.json', schedules);
  }

  async updateUserRole(actor, userId, role) {
    if (!ROLE_LABELS[role]) throw new ApiError(400, 'Неизвестный тип доступа.');
    if (role !== 'owner') normalizeAccountRole(role);
    if (actor.role !== 'owner') {
      throw new ApiError(403, 'Только владелец может менять тип учетной записи.');
    }
    const users = await this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) throw new ApiError(404, 'Пользователь не найден.');

    const ownerCount = users.filter((user) => user.role === 'owner').length;
    if (target.role === 'owner' && role !== 'owner' && ownerCount <= 1) {
      throw new ApiError(400, 'Нельзя убрать последнего владельца.');
    }

    target.role = role;
    target.allowedSections = role === 'owner' ? allSectionIds() : normalizeAllowedSections(target.allowedSections || []);
    target.allowedPoints = normalizeAllowedPointsForRole(role, target.allowedPoints || []);
    target.allowedReports = normalizeAllowedReportsForRole(role, target.allowedSections, target.allowedReports || []);
    assertUniqueAdminPointAssignments(users, target);
    target.updatedAt = new Date().toISOString();
    await this.saveUsers(users);
    await this.audit('user.role_changed', { userId, role }, actor.id);
    return sanitizeUser(target);
  }

  async updatePassword(userId, newPassword, actorId = userId) {
    const users = await this.listUsers();
    const target = users.find((user) => user.id === userId);
    if (!target) throw new ApiError(404, 'Пользователь не найден.');
    target.password = hashPassword(newPassword);
    target.updatedAt = new Date().toISOString();
    await this.saveUsers(users);
    await this.audit('user.password_changed', { userId }, actorId);
    return sanitizeUser(target);
  }

  async createSession(userId) {
    const sessions = await this.loadJson('sessions.json', {});
    const sid = crypto.randomBytes(32).toString('base64url');
    sessions[sid] = {
      userId,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    };
    await this.saveJson('sessions.json', sessions);
    return sid;
  }

  async getSession(sid) {
    if (!sid) return null;
    const sessions = await this.loadJson('sessions.json', {});
    const session = sessions[sid];
    if (!session) return null;

    if (new Date(session.expiresAt).getTime() <= Date.now()) {
      delete sessions[sid];
      await this.saveJson('sessions.json', sessions);
      return null;
    }
    return session;
  }

  async deleteSession(sid) {
    const sessions = await this.loadJson('sessions.json', {});
    if (sessions[sid]) {
      delete sessions[sid];
      await this.saveJson('sessions.json', sessions);
    }
  }

  async getSchedule(pointId, month, actor) {
    validatePointAndMonth(pointId, month);
    requireSectionAccess(actor, 'schedule');
    requireSchedulePointAccess(actor, pointId);
    const schedules = await this.loadJson('schedules.json', {});
    const key = scheduleKey(pointId, month);
    const users = await this.listUsers();
    const claims = normalizeClaims(await this.loadJson('claims.json', []));
    applyMonthlyPremiumDistribution(schedules, users, month);
    applyMonthlyClaimDistribution(schedules, users, claims, month);
    const saved = schedules[key] || { pointId, month, rows: [], removedEmployeeIds: [], updatedAt: null, updatedBy: null };
    const employeeOptions = scheduleEmployeeOptions(actor, users, month, schedules, pointId);
    const displayEmployeeOptions = scheduleDisplayEmployeeOptions(actor, users, month, schedules, pointId);
    const runnerOptions = scheduleRunnerOptions(actor, users, month, schedules, pointId);
    const removedEmployeeIds = normalizeScheduleRemovedEmployeeIds(saved.removedEmployeeIds);
    const removedEmployeeSet = new Set(removedEmployeeIds);
    let rows = hydrateScheduleRows(saved.rows || [], users, getDaysInMonth(month), month)
      .filter((row) => scheduleRowBelongsToPoint(row, users, pointId));

    for (const employee of displayEmployeeOptions) {
      if (removedEmployeeSet.has(employee.id)) continue;
      const exists = rows.some((row) => row.employeeId === employee.id);
      if (!exists) {
        rows.push({
          id: crypto.randomUUID(),
          employeeId: employee.id,
          employeeName: employee.fullName,
          rowType: employee.rowType || 'employee',
          bonusExtra: employee.premium.active || employee.premium.assignedPointId ? employee.premium.amount : '',
          premiumActive: employee.premium.active,
          premiumStartDate: employee.premium.startDate,
          premiumAssignedPointId: employee.premium.assignedPointId || '',
          claims: '',
          claimAssignedPointId: '',
          days: {},
        });
      }
    }

    rows = applyPremiumToScheduleRows(rows, users, { ...schedules, [key]: { ...saved, rows } }, month, pointId);
    rows = applyClaimsToScheduleRows(rows, users, { ...schedules, [key]: { ...saved, rows } }, claims, month, pointId);

    const canSeePointRows = canManageAllSchedule(actor) || isEmployeeLikeRole(actor.role);
    const visibleRows = sanitizeScheduleRowsForActor(
      canSeePointRows ? rows : rows.filter((row) => row.employeeId === actor.id),
      actor,
    );
    const summaryRows = rows.filter((row) => row.rowType !== 'runner');
    const visibleSummaryRows = scheduleSummaryForActor(summaryRows, actor, month);

    return {
      ...saved,
      pointId,
      month,
      pointName: pointName(pointId),
      daysInMonth: getDaysInMonth(month),
      removedEmployeeIds,
      rows: visibleRows,
      summaryRows: visibleSummaryRows,
      employeeOptions: sanitizeScheduleEmployeeOptionsForActor(employeeOptions, actor),
      runnerOptions: sanitizeScheduleEmployeeOptionsForActor(runnerOptions, actor),
    };
  }

  async saveSchedule(actor, pointId, month, rows, removedEmployeeIds = []) {
    validatePointAndMonth(pointId, month);
    requireSectionAccess(actor, 'schedule');
    requireSchedulePointAccess(actor, pointId);
    const users = await this.listUsers();
    const schedules = await this.loadJson('schedules.json', {});
    const employeeOptions = scheduleValidationEmployeeOptions(actor, users, month, schedules, pointId);
    const normalizedRows = validateScheduleRowsForSave(month, rows, employeeOptions, schedules[scheduleKey(pointId, month)], actor);
    const claims = normalizeClaims(await this.loadJson('claims.json', []));
    const key = scheduleKey(pointId, month);
    const saved = schedules[key] || { pointId, month, rows: [], removedEmployeeIds: [], updatedAt: null, updatedBy: null };
    const existingRows = hydrateScheduleRows(saved.rows || [], users, getDaysInMonth(month), month);
    const scheduleRows = canManageAllSchedule(actor)
      ? normalizedRows
      : mergeSelfScheduleRows(existingRows, normalizedRows, actor.id);
    const scheduleRemovedEmployeeIds = canManageAllSchedule(actor)
      ? resolveScheduleRemovedEmployeeIds(saved, scheduleRows, removedEmployeeIds)
      : normalizeScheduleRemovedEmployeeIds(saved.removedEmployeeIds)
          .filter((id) => !scheduleRows.some((row) => row.employeeId === id));

    schedules[key] = {
      pointId,
      month,
      rows: scheduleRows,
      removedEmployeeIds: scheduleRemovedEmployeeIds,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    };
    applyMonthlyPremiumDistribution(schedules, users, month);
    applyMonthlyClaimDistribution(schedules, users, claims, month);
    await this.saveJson('schedules.json', schedules);
    await this.audit('schedule.saved', { pointId, month, rows: normalizedRows.length }, actor.id);
    return this.getSchedule(pointId, month, actor);
  }

  async listRepairs(actor) {
    requireSectionAccess(actor, 'repairs');
    const users = await this.listUsers();
    const repairs = await this.loadJson('repairs.json', []);
    const points = await this.loadJson('retail_points.json', []);
    const allowedPointIds = new Set(visibleRepairPointsFor(actor).map((point) => point.id));
    const visible = canViewRepairsByOtherAuthors(actor)
      ? repairs.filter((repair) => allowedPointIds.has(repair.pointId))
      : repairs.filter((repair) => repair.createdBy === actor.id && allowedPointIds.has(repair.pointId));

    return visible
      .map((repair) => hydrateRepair(repair, users, points))
      .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());
  }

  async createRepair(actor, input) {
    requireSectionAccess(actor, 'repairs');
    const repair = validateRepairRequest(input);
    requireRepairPointAccess(actor, repair.pointId);
    const repairs = await this.loadJson('repairs.json', []);
    const points = await this.loadJson('retail_points.json', []);
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      pointId: repair.pointId,
      title: repair.title,
      description: repair.description,
      priority: repair.priority,
      status: 'new',
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
      attachments: [],
    };
    record.attachments = await createRepairAttachments(actor, record, input.attachments);
    repairs.push(record);
    await this.saveJson('repairs.json', repairs);
    await this.audit('repair.created', {
      repairId: record.id,
      pointId: record.pointId,
      priority: record.priority,
      attachments: record.attachments.length,
      googleDriveStatuses: record.attachments.map((attachment) => attachment.googleDrive?.status || 'unknown'),
    }, actor.id);
    return hydrateRepair(record, await this.listUsers(), points);
  }

  async getRepairAttachmentFile(actor, repairId, attachmentId) {
    const repairs = await this.loadJson('repairs.json', []);
    const target = repairs.find((repair) => repair.id === repairId);
    assertCanViewRepair(actor, target);
    return repairAttachmentFileFromRepair(target, attachmentId);
  }

  async updateRepair(actor, repairId, input) {
    if (!canManageRepairs(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const patch = validateRepairPatch(input);
    const repairs = await this.loadJson('repairs.json', []);
    const target = repairs.find((repair) => repair.id === repairId);
    if (!target) throw new ApiError(404, 'Заявка на ремонт не найдена.');
    requireSectionAccess(actor, 'repairs');
    requireRepairPointAccess(actor, target.pointId);
    const points = await this.loadJson('retail_points.json', []);

    Object.assign(target, {
      status: patch.status,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    await this.saveJson('repairs.json', repairs);
    await this.audit('repair.updated', { repairId: target.id, status: target.status }, actor.id);
    return hydrateRepair(target, await this.listUsers(), points);
  }

  async deleteRepair(actor, repairId) {
    if (!canDeleteRepairs(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const repairs = await this.loadJson('repairs.json', []);
    const target = repairs.find((repair) => repair.id === repairId);
    if (!target) throw new ApiError(404, 'Заявка на ремонт не найдена.');
    requireRepairPointAccess(actor, target.pointId);
    const points = await this.loadJson('retail_points.json', []);
    const googleDriveCleanup = await deleteRepairAttachmentsFromGoogleDrive(target.attachments);
    const failed = googleDriveCleanup.find((item) => ['failed', 'unavailable'].includes(item.status));
    if (failed) {
      await this.audit('repair.delete_failed', { repairId, googleDriveCleanupStatuses: googleDriveCleanup.map((item) => item.status) }, actor.id);
      throw new ApiError(503, `Заявка сохранена. Не удалось удалить вложения: ${failed.reason}`);
    }
    await this.saveJson('repairs.json', repairs.filter((repair) => repair.id !== repairId));
    await this.audit('repair.deleted', { repairId, pointId: target.pointId, attachments: googleDriveCleanup.length,
      googleDriveCleanupStatuses: googleDriveCleanup.map((item) => item.status) }, actor.id);
    return { repair: hydrateRepair(target, await this.listUsers(), points), googleDriveCleanup };
  }

  async listTasks(actor) {
    requireSectionAccess(actor, 'tasks');
    const users = await this.listUsers();
    const tasks = normalizeTasks(await this.loadJson('tasks.json', []));
    return tasks
      .filter((task) => canManageTasks(actor) || task.createdBy === actor.id || task.assigneeId === actor.id)
      .map((task) => hydrateTask(task, users))
      .sort((left, right) => taskSortTime(right) - taskSortTime(left));
  }

  async createTask(actor, input) {
    requireSectionAccess(actor, 'tasks');
    const users = await this.listUsers();
    const task = validateTaskRequest(input, users);
    const tasks = normalizeTasks(await this.loadJson('tasks.json', []));
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      title: task.title,
      assigneeId: task.assigneeId,
      priority: task.priority,
      deadline: task.deadline,
      description: task.description,
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
      attachments: [],
    };
    record.attachments = await createTaskAttachments(actor, record, input.attachments);
    tasks.push(record);
    await this.saveJson('tasks.json', tasks);
    await this.audit('task.created', {
      taskId: record.id,
      assigneeId: record.assigneeId,
      priority: record.priority,
      deadline: record.deadline,
      attachments: record.attachments.length,
      googleDriveStatuses: record.attachments.map((attachment) => attachment.googleDrive?.status || 'unknown'),
    }, actor.id);
    const emailDelivery = await sendTaskNotificationEmail(this, {
      task: record,
      assignee: users.find((user) => user.id === record.assigneeId),
      author: actor,
    });
    await this.audit('task.notification_email', {
      taskId: record.id,
      assigneeId: record.assigneeId,
      status: emailDelivery.status,
      sourceUnavailable: Boolean(emailDelivery.sourceUnavailable),
      reason: emailDelivery.reason || '',
    }, actor.id);
    return {
      ...hydrateTask(record, users),
      emailDelivery: publicDelivery(emailDelivery),
    };
  }

  async getTaskAttachmentFile(actor, taskId, attachmentId) {
    const tasks = normalizeTasks(await this.loadJson('tasks.json', []));
    const target = tasks.find((task) => task.id === taskId);
    assertCanViewTask(actor, target);
    return taskAttachmentFileFromTask(target, attachmentId);
  }

  async listRequests(actor) {
    const users = await this.listUsers();
    const requests = normalizeRequests(await this.loadJson('requests.json', []));
    return requests
      .filter((request) => canManageRequests(actor) || request.createdBy === actor.id)
      .map((request) => hydrateRequest(request, users))
      .sort((left, right) => requestSortTime(right) - requestSortTime(left));
  }

  async createRequest(actor, input) {
    const request = validateRequestRequest(input);
    requireRequestPointAccess(actor, request.pointId);
    const requests = normalizeRequests(await this.loadJson('requests.json', []));
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      number: nextRequestNumber(requests),
      date: now.slice(0, 10),
      pointId: request.pointId,
      urgency: request.urgency,
      type: request.type,
      title: request.title,
      description: request.description,
      status: 'new',
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
      attachments: [],
    };
    record.attachments = await createRequestAttachments(actor, record, input.attachments);
    requests.push(record);
    await this.saveJson('requests.json', requests);
    await this.audit('request.created', {
      requestId: record.id,
      number: record.number,
      pointId: record.pointId,
      urgency: record.urgency,
      type: record.type,
      attachments: record.attachments.length,
      googleDriveStatuses: record.attachments.map((attachment) => attachment.googleDrive?.status || 'unknown'),
    }, actor.id);
    return hydrateRequest(record, await this.listUsers());
  }

  async getRequestAttachmentFile(actor, requestId, attachmentId) {
    const requests = normalizeRequests(await this.loadJson('requests.json', []));
    const target = requests.find((request) => request.id === requestId);
    assertCanViewRequest(actor, target);
    return requestAttachmentFileFromRequest(target, attachmentId);
  }

  async updateRequest(actor, requestId, input) {
    if (!canManageRequests(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const patch = validateRequestPatch(input);
    const requests = normalizeRequests(await this.loadJson('requests.json', []));
    const target = requests.find((request) => request.id === requestId);
    if (!target) throw new ApiError(404, 'Заявка не найдена.');
    Object.assign(target, {
      status: patch.status,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    await this.saveJson('requests.json', requests);
    await this.audit('request.updated', { requestId: target.id, number: target.number, status: target.status }, actor.id);
    return hydrateRequest(target, await this.listUsers());
  }

  async deleteRequest(actor, requestId) {
    if (!canManageRequests(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const requests = normalizeRequests(await this.loadJson('requests.json', []));
    const index = requests.findIndex((request) => request.id === requestId);
    if (index === -1) throw new ApiError(404, 'Заявка не найдена.');
    const [deleted] = requests.splice(index, 1);
    const attachments = normalizeRequestAttachments(deleted.attachments);
    const googleDriveCleanup = await deleteRequestAttachmentsFromGoogleDrive(attachments);
    const failedCleanup = googleDriveCleanup.find((cleanup) => ['failed', 'unavailable'].includes(cleanup.status));
    if (failedCleanup) {
      throw new ApiError(503, failedCleanup.reason || 'Google Drive не удалил файл заявки.');
    }
    await this.saveJson('requests.json', requests);
    await this.audit('request.deleted', {
      requestId: deleted.id,
      number: deleted.number,
      attachments: attachments.length,
      googleDriveCleanupStatuses: googleDriveCleanup.map((cleanup) => cleanup.status),
    }, actor.id);
    return {
      request: hydrateRequest(deleted, await this.listUsers()),
      googleDriveCleanup,
    };
  }

  async listExpenses(actor) {
    requireSectionAccess(actor, 'expenses');
    const users = await this.listUsers();
    const expenses = await this.loadJson('expenses.json', []);
    const allowedPointIds = new Set(visibleExpensePointsFor(actor).map((point) => point.id));
    const visible = canManageExpenses(actor)
      ? expenses.filter((expense) => allowedPointIds.has(expense.pointId))
      : expenses.filter((expense) => expense.createdBy === actor.id && allowedPointIds.has(expense.pointId));

    return visible
      .map((expense) => hydrateExpense(expense, users))
      .sort((left, right) => expenseSortTime(right) - expenseSortTime(left));
  }

  async createExpense(actor, input) {
    requireSectionAccess(actor, 'expenses');
    if (!canManageExpenses(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const expense = validateExpenseRequest(input);
    requireExpensePointAccess(actor, expense.pointId);
    const upload = normalizeReceiptUpload(input.receipt);
    const now = new Date().toISOString();
    const receiptContext = {
      pointId: expense.pointId,
      expenseDate: expense.expenseDate,
      createdByName: actor.fullName,
      createdAt: now,
    };
    upload.archiveName = archiveReceiptName(upload, receiptContext);
    const receipt = await this.saveReceiptFile(upload);
    const expenses = await this.loadJson('expenses.json', []);
    const record = {
      id: crypto.randomUUID(),
      pointId: expense.pointId,
      expenseDate: expense.expenseDate,
      expenseType: expense.expenseType,
      amount: expense.amount,
      paymentMethod: expense.paymentMethod,
      comment: expense.comment,
      receipt,
      googleDrive: await archiveReceiptToGoogleDrive(upload, {
        pointId: expense.pointId,
        expenseDate: expense.expenseDate,
        createdByName: actor.fullName,
        amount: expense.amount,
        createdAt: now,
      }),
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };

    expenses.push(record);
    await this.saveJson('expenses.json', expenses);
    await this.audit('expense.created', {
      expenseId: record.id,
      pointId: record.pointId,
      expenseType: record.expenseType,
      amount: record.amount,
      paymentMethod: record.paymentMethod,
      hasComment: Boolean(record.comment),
      receiptId: receipt.id,
      googleDriveStatus: record.googleDrive.status,
    }, actor.id);
    return hydrateExpense(record, await this.listUsers());
  }

  async deleteExpense(actor, expenseId) {
    requireSectionAccess(actor, 'expenses');
    if (!canManageExpenses(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const expenses = await this.loadJson('expenses.json', []);
    const index = expenses.findIndex((expense) => expense.id === expenseId);
    if (index === -1) {
      throw new ApiError(404, 'Хозрасход не найден.');
    }
    const [deleted] = expenses.splice(index, 1);
    requireExpensePointAccess(actor, deleted.pointId);
    await this.saveJson('expenses.json', expenses);
    const googleDriveCleanup = await deleteArchivedReceiptFromGoogleDrive(deleted.googleDrive);
    await this.deleteReceiptFile(deleted.receipt);
    await this.audit('expense.deleted', {
      expenseId: deleted.id,
      pointId: deleted.pointId,
      amount: deleted.amount,
      receiptId: deleted.receipt?.id || '',
      googleDriveFileId: deleted.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
      googleDriveCleanupReason: googleDriveCleanup.reason || '',
    }, actor.id);
    const hydrated = hydrateExpense(deleted, await this.listUsers());
    hydrated.googleDriveCleanup = googleDriveCleanup;
    return hydrated;
  }

  async getExpenseByReceiptId(actor, receiptId) {
    const expenses = await this.listExpenses(actor);
    return expenses.find((expense) => expense.receipt?.id === receiptId) || null;
  }

  async listDevelopmentProposals(actor) {
    if (!canViewDevelopment(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const proposals = normalizeDevelopmentProposals(await this.loadJson('development_proposals.json', []));
    return proposals
      .filter((proposal) => canManageDevelopment(actor) || proposal.createdBy === actor.id)
      .map((proposal) => sanitizeDevelopmentProposal(proposal, actor))
      .sort((left, right) => new Date(right.updatedAt || right.createdAt).getTime() - new Date(left.updatedAt || left.createdAt).getTime());
  }

  async createDevelopmentProposal(actor, input) {
    if (!canCreateDevelopmentProposal(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const proposal = validateDevelopmentProposalRequest(input);
    const proposals = normalizeDevelopmentProposals(await this.loadJson('development_proposals.json', []));
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      ...proposal,
      status: 'new',
      ownerComment: '',
      codexTask: '',
      attachments: [],
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };
    proposals.push(record);
    await this.saveJson('development_proposals.json', proposals);
    await this.audit('development_proposal.created', { proposalId: record.id, title: record.title }, actor.id);
    return sanitizeDevelopmentProposal(record, actor);
  }

  async updateDevelopmentProposal(actor, proposalId, input) {
    if (!canManageDevelopment(actor)) {
      throw new ApiError(403, 'Только владелец может менять статус и ТЗ предложения.');
    }
    const proposals = normalizeDevelopmentProposals(await this.loadJson('development_proposals.json', []));
    const target = proposals.find((proposal) => proposal.id === proposalId);
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    const patch = validateDevelopmentReviewPatch(input, target.status);
    Object.assign(target, patch, {
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    await this.saveJson('development_proposals.json', proposals);
    await this.audit('development_proposal.reviewed', {
      proposalId: target.id,
      status: target.status,
      hasCodexTask: Boolean(target.codexTask),
    }, actor.id);
    return sanitizeDevelopmentProposal(target, actor);
  }

  async deleteDevelopmentProposal(actor, proposalId) {
    const proposals = normalizeDevelopmentProposals(await this.loadJson('development_proposals.json', []));
    const index = proposals.findIndex((proposal) => proposal.id === proposalId);
    const target = proposals[index];
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    assertCanDeleteDevelopmentProposal(actor, target);
    const attachments = normalizeDevelopmentAttachments(target.attachments);
    const googleDriveCleanup = await deleteDevelopmentAttachmentsFromGoogleDrive(attachments);
    const failedCleanup = googleDriveCleanup.find((cleanup) => ['failed', 'unavailable'].includes(cleanup.status));
    if (failedCleanup) {
      throw new ApiError(503, failedCleanup.reason || 'Google Drive не удалил файл предложения.');
    }
    proposals.splice(index, 1);
    await this.saveJson('development_proposals.json', proposals);
    await this.audit('development_proposal.deleted', {
      proposalId: target.id,
      title: target.title,
      attachments: attachments.length,
      googleDriveCleanupStatuses: googleDriveCleanup.map((cleanup) => cleanup.status),
    }, actor.id);
    return {
      proposal: sanitizeDevelopmentProposal(target, actor),
      googleDriveCleanup,
    };
  }

  async addDevelopmentAttachment(actor, proposalId, input) {
    const proposals = normalizeDevelopmentProposals(await this.loadJson('development_proposals.json', []));
    const target = proposals.find((proposal) => proposal.id === proposalId);
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    assertCanModifyDevelopmentAttachments(actor, target);
    const upload = normalizeDevelopmentAttachmentUpload(input.file);
    upload.archiveName = developmentAttachmentArchiveName(upload);
    const googleDrive = await archiveDevelopmentAttachmentToGoogleDrive(upload, target);
    const attachment = {
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      storedFile: googleDrive.status === 'uploaded' ? null : developmentStoredAttachmentFile(upload),
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    };
    target.attachments = [...normalizeDevelopmentAttachments(target.attachments), attachment];
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    await this.saveJson('development_proposals.json', proposals);
    await this.audit('development_attachment.created', {
      proposalId: target.id,
      attachmentId: attachment.id,
      googleDriveFileId: googleDrive.fileId || '',
      googleDriveStatus: googleDrive.status,
      storedFallback: googleDrive.status !== 'uploaded',
    }, actor.id);
    return {
      proposal: sanitizeDevelopmentProposal(target, actor),
      attachment: sanitizeDevelopmentAttachment(attachment, target.id),
    };
  }

  async getDevelopmentAttachmentFile(actor, proposalId, attachmentId) {
    const proposals = normalizeDevelopmentProposals(await this.loadJson('development_proposals.json', []));
    const target = proposals.find((proposal) => proposal.id === proposalId);
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    assertCanViewDevelopmentProposal(actor, target);
    return developmentAttachmentFileFromProposals(proposals, proposalId, attachmentId);
  }

  async deleteDevelopmentAttachment(actor, proposalId, attachmentId) {
    const proposals = normalizeDevelopmentProposals(await this.loadJson('development_proposals.json', []));
    const target = proposals.find((proposal) => proposal.id === proposalId);
    if (!target) throw new ApiError(404, 'Предложение не найдено.');
    assertCanModifyDevelopmentAttachments(actor, target);
    const attachments = normalizeDevelopmentAttachments(target.attachments);
    const attachment = attachments.find((item) => item.id === attachmentId);
    if (!attachment) throw new ApiError(404, 'Файл не найден.');
    const googleDriveCleanup = await deleteArchivedDevelopmentAttachmentFromGoogleDrive(attachment.googleDrive);
    if (['failed', 'unavailable'].includes(googleDriveCleanup.status)) {
      throw new ApiError(503, googleDriveCleanup.reason || 'Google Drive не удалил файл.');
    }
    target.attachments = attachments.filter((item) => item.id !== attachmentId);
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    await this.saveJson('development_proposals.json', proposals);
    await this.audit('development_attachment.deleted', {
      proposalId: target.id,
      attachmentId: attachment.id,
      googleDriveFileId: attachment.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
    }, actor.id);
    return {
      proposal: sanitizeDevelopmentProposal(target, actor),
      attachment: sanitizeDevelopmentAttachment(attachment, target.id),
      googleDriveCleanup,
    };
  }

  async listClaims(actor) {
    requireSectionAccess(actor, 'claims');
    const users = await this.listUsers();
    const claims = normalizeClaims(await this.loadJson('claims.json', []));
    const allowedPointIds = new Set(visibleClaimPointsFor(actor).map((point) => point.id));
    const visible = canManageClaims(actor)
      ? claims.filter((claim) => allowedPointIds.has(claim.pointId))
      : claims.filter((claim) => allowedPointIds.has(claim.pointId));

    return visible
      .map((claim) => hydrateClaim(claim, users, actor))
      .sort((left, right) => claimSortTime(right) - claimSortTime(left));
  }

  async createClaim(actor, input) {
    requireSectionAccess(actor, 'claims');
    if (!canManageClaims(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const users = await this.listUsers();
    const companies = normalizeCompanies(await this.loadJson('companies.json', []));
    const claim = validateClaimRequest(input, users, companies);
    requireClaimPointAccess(actor, claim.pointId);
    const claims = normalizeClaims(await this.loadJson('claims.json', []));
    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      ...claim,
      attachments: [],
      createdBy: actor.id,
      createdByName: actor.fullName,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };
    record.attachments = await createClaimAttachments(actor, record, input.attachments);

    claims.push(record);
    await this.saveJson('claims.json', claims);
    await this.audit('claim.created', {
      claimId: record.id,
      pointId: record.pointId,
      date: record.date,
      resolutionDate: record.resolutionDate,
      amount: record.amount,
      status: record.status,
      guiltyEmployeeId: record.guiltyEmployeeId,
      attachments: record.attachments.length,
      googleDriveStatuses: record.attachments.map((attachment) => attachment.googleDrive?.status || 'unknown'),
    }, actor.id);
    return hydrateClaim(record, users, actor);
  }

  async updateClaim(actor, claimId, input) {
    requireSectionAccess(actor, 'claims');
    if (!canManageClaims(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const users = await this.listUsers();
    const claims = normalizeClaims(await this.loadJson('claims.json', []));
    const index = claims.findIndex((claim) => claim.id === claimId);
    if (index === -1) {
      throw new ApiError(404, 'Претензия не найдена.');
    }
    const current = claims[index];
    requireClaimPointAccess(actor, current.pointId);
    const companies = normalizeCompanies(await this.loadJson('companies.json', []));
    const patch = validateClaimRequest(input, users, companies);
    requireClaimPointAccess(actor, patch.pointId);
    const updated = {
      ...current,
      ...patch,
      attachments: normalizeClaimAttachments(current.attachments),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    };
    claims[index] = updated;
    await this.saveJson('claims.json', claims);
    await this.audit('claim.updated', {
      claimId: updated.id,
      pointId: updated.pointId,
      date: updated.date,
      resolutionDate: updated.resolutionDate,
      amount: updated.amount,
      status: updated.status,
      guiltyEmployeeId: updated.guiltyEmployeeId,
    }, actor.id);
    return hydrateClaim(updated, users, actor);
  }

  async deleteClaim(actor, claimId) {
    requireSectionAccess(actor, 'claims');
    if (!canManageClaims(actor)) {
      throw new ApiError(403, 'Недостаточно прав.');
    }
    const claims = normalizeClaims(await this.loadJson('claims.json', []));
    const index = claims.findIndex((claim) => claim.id === claimId);
    if (index === -1) {
      throw new ApiError(404, 'Претензия не найдена.');
    }
    const [deleted] = claims.splice(index, 1);
    requireClaimPointAccess(actor, deleted.pointId);
    const googleDriveCleanup = await deleteClaimAttachmentsFromGoogleDrive(deleted.attachments);
    await this.saveJson('claims.json', claims);
    await this.audit('claim.deleted', {
      claimId: deleted.id,
      pointId: deleted.pointId,
      date: deleted.date,
      resolutionDate: deleted.resolutionDate,
      amount: deleted.amount,
      status: deleted.status,
      guiltyEmployeeId: deleted.guiltyEmployeeId,
      googleDriveCleanup,
    }, actor.id);
    const result = hydrateClaim(deleted, await this.listUsers(), actor);
    result.googleDriveCleanup = googleDriveCleanup;
    return result;
  }

  async getClaimAttachmentFile(actor, claimId, attachmentId) {
    requireSectionAccess(actor, 'claims');
    const claims = normalizeClaims(await this.loadJson('claims.json', []));
    const target = claims.find((claim) => claim.id === claimId);
    if (!target) throw new ApiError(404, 'Претензия не найдена.');
    requireClaimPointAccess(actor, target.pointId);
    return claimAttachmentFileFromClaim(target, attachmentId);
  }

  async saveReceiptFile(upload) {
    const storageFileName = upload.archiveName || `${upload.id}.${upload.extension}`;
    await this.saveJson(`receipt:${upload.id}.json`, {
      id: upload.id,
      fileName: storageFileName,
      storageFileName,
      mimeType: upload.mimeType,
      size: upload.size,
      base64: upload.buffer.toString('base64'),
      createdAt: new Date().toISOString(),
    });
    return {
      id: upload.id,
      fileName: storageFileName,
      storageFileName,
      mimeType: upload.mimeType,
      size: upload.size,
      storage: 'supabase-app-kv',
      url: `/api/receipts/${upload.id}`,
    };
  }

  async readReceiptFile(receipt) {
    const id = normalizeText(receipt?.id);
    if (!id) throw new ApiError(404, 'Чек не найден.');
    const stored = await this.loadJson(`receipt:${id}.json`, null);
    if (!stored?.base64) {
      throw new ApiError(404, 'Файл чека недоступен.');
    }
    return {
      buffer: Buffer.from(stored.base64, 'base64'),
      mimeType: stored.mimeType || receipt.mimeType || 'application/octet-stream',
      fileName: stored.fileName || receipt.fileName || `${id}.jpg`,
    };
  }

  async deleteReceiptFile(receipt) {
    const id = normalizeText(receipt?.id);
    if (!id) return;
    try {
      await this.supabaseFetch(`/rest/v1/app_kv?key=eq.${encodeURIComponent(`receipt:${id}.json`)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      });
    } catch {
      // Receipt cleanup is best effort; deleting the expense record is the source of truth.
    }
  }

  async listRetailPoints(actor) {
    requireSectionAccess(actor, 'points');
    const users = await this.listUsers();
    const rawPoints = await this.loadJson('retail_points.json', []);
    const seeded = mergeRetailPointSeeds(rawPoints);
    if (seeded.changed || retailPointProfitDistributionDefaultsMissing(rawPoints) || retailPointCostDefaultsMissing(rawPoints)) {
      await this.saveRetailPoints(seeded.points);
      if (retailPointCostDefaultsMissing(rawPoints)) await this.audit('retail_point.cost_history_initialized', { count: rawPoints.length }, actor.id);
    }
    const points = seeded.points;
    syncRuntimePoints(points);
    return points
      .map((point) => hydrateRetailPoint(point, users))
      .sort((left, right) => left.name.localeCompare(right.name, 'ru'));
  }

  async saveRetailPoints(points) {
    const normalized = normalizeRetailPoints(points, { includeDefaults: false });
    syncRuntimePoints(normalizeRetailPoints(normalized));
    await this.saveJson('retail_points.json', normalized);
  }

  async createRetailPoint(actor, input) {
    if (!canManageRetailPoints(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const users = await this.listUsers();
    const points = normalizeRetailPoints(await this.loadJson('retail_points.json', []));
    const point = { ...validateRetailPointRecord(input, users), ...retailPointCostsForCreate(input, actor) };
    const duplicate = points.find((item) => item.name.toLowerCase() === point.name.toLowerCase());
    if (duplicate) throw new ApiError(409, 'Торговая точка с таким названием уже есть.');
    const now = new Date().toISOString();
    const record = {
      id: `retail_${crypto.randomUUID()}`,
      ...point,
      documents: [],
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };
    points.push(record);
    await this.saveRetailPoints(points);
    await this.audit('retail_point.created', { pointId: record.id, name: record.name }, actor.id);
    return hydrateRetailPoint(record, users);
  }

  async updateRetailPoint(actor, pointId, patch) {
    if (!canManageRetailPoints(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const users = await this.listUsers();
    const points = normalizeRetailPoints(await this.loadJson('retail_points.json', []));
    const target = points.find((point) => point.id === pointId);
    if (!target) throw new ApiError(404, 'Торговая точка не найдена.');
    const next = { ...validateRetailPointRecord({ ...target, ...patch }, users), ...retailPointCostsForUpdate(target, patch, actor) };
    const duplicate = points.find((point) => point.id !== pointId && point.name.toLowerCase() === next.name.toLowerCase());
    if (duplicate) throw new ApiError(409, 'Торговая точка с таким названием уже есть.');
    Object.assign(target, next, {
      documents: normalizeRetailPointDocuments(target.documents),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    await this.saveRetailPoints(points);
    await this.audit('retail_point.updated', { pointId: target.id, name: target.name, costChanges: retailPointCostChanges(patch) }, actor.id);
    return hydrateRetailPoint(target, users);
  }

  async addRetailPointDocument(actor, pointId, input) {
    if (!canManageRetailPoints(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const users = await this.listUsers();
    const points = normalizeRetailPoints(await this.loadJson('retail_points.json', []));
    const target = points.find((point) => point.id === pointId);
    if (!target) throw new ApiError(404, 'Торговая точка не найдена.');
    const upload = normalizeRetailPointDocumentUpload(input.file);
    upload.archiveName = retailPointDocumentArchiveName(upload);
    const googleDrive = await archiveRetailPointDocumentToGoogleDrive(upload, target);
    if (googleDrive.status !== 'uploaded') {
      throw new ApiError(503, googleDrive.reason || 'Google Drive недоступен.');
    }
    const document = {
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    };
    target.documents = [...normalizeRetailPointDocuments(target.documents), document];
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    await this.saveRetailPoints(points);
    await this.audit('retail_point_document.created', {
      pointId: target.id,
      documentId: document.id,
      googleDriveFileId: googleDrive.fileId || '',
    }, actor.id);
    return {
      point: hydrateRetailPoint(target, users),
      document: sanitizeRetailPointDocument(document),
    };
  }

  async deleteRetailPointDocument(actor, pointId, documentId) {
    if (!canManageRetailPoints(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const users = await this.listUsers();
    const points = normalizeRetailPoints(await this.loadJson('retail_points.json', []));
    const target = points.find((point) => point.id === pointId);
    if (!target) throw new ApiError(404, 'Торговая точка не найдена.');
    const documents = normalizeRetailPointDocuments(target.documents);
    const document = documents.find((item) => item.id === documentId);
    if (!document) throw new ApiError(404, 'Документ не найден.');
    const googleDriveCleanup = await deleteArchivedRetailPointDocumentFromGoogleDrive(document.googleDrive);
    if (['failed', 'unavailable'].includes(googleDriveCleanup.status)) {
      throw new ApiError(503, googleDriveCleanup.reason || 'Google Drive не удалил документ.');
    }
    target.documents = documents.filter((item) => item.id !== documentId);
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    await this.saveRetailPoints(points);
    await this.audit('retail_point_document.deleted', {
      pointId: target.id,
      documentId: document.id,
      googleDriveFileId: document.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
    }, actor.id);
    return {
      point: hydrateRetailPoint(target, users),
      document: sanitizeRetailPointDocument(document),
      googleDriveCleanup,
    };
  }

  async listCompanies(actor) {
    requireSectionAccess(actor, 'companies');
    const rawCompanies = await this.loadJson('companies.json', []);
    const companies = normalizeCompanies(rawCompanies);
    if (companyTaxDefaultsMissing(rawCompanies)) {
      await this.saveCompanies(companies);
    }
    return visibleCompaniesForActor(actor, companies)
      .map(hydrateCompany)
      .sort((left, right) => (left.shortName || left.name).localeCompare(right.shortName || right.name, 'ru'));
  }

  async saveCompanies(companies) {
    await this.saveJson('companies.json', normalizeCompanies(companies, { includeDefaults: false }));
  }

  async createCompany(actor, input) {
    if (!canManageCompanies(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const companies = normalizeCompanies(await this.loadJson('companies.json', []));
    const company = validateCompanyRecord(input);
    assertCanAssignCompanyPoints(actor, company.pointIds);
    assertUniqueCompanyPointAssignments(companies, company);
    const duplicate = companies.find((item) => companyDuplicateMatches(item, company));
    if (duplicate) throw new ApiError(409, 'Компания с такими реквизитами уже есть.');
    const now = new Date().toISOString();
    const record = {
      id: `company_${crypto.randomUUID()}`,
      ...company,
      documents: [],
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.id,
    };
    companies.push(record);
    await this.saveCompanies(companies);
    await this.audit('company.created', { companyId: record.id, shortName: record.shortName }, actor.id);
    return hydrateCompany(record);
  }

  async updateCompany(actor, companyId, patch) {
    if (!canManageCompanies(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const companies = normalizeCompanies(await this.loadJson('companies.json', []));
    const target = companies.find((company) => company.id === companyId);
    if (!target) throw new ApiError(404, 'Компания не найдена.');
    assertCanViewCompany(actor, target);
    const next = validateCompanyRecord({ ...target, ...patch });
    assertCanAssignCompanyPoints(actor, next.pointIds);
    assertUniqueCompanyPointAssignments(companies, next, companyId);
    const duplicate = companies.find((company) => company.id !== companyId && companyDuplicateMatches(company, next));
    if (duplicate) throw new ApiError(409, 'Компания с такими реквизитами уже есть.');
    Object.assign(target, next, {
      documents: normalizeCompanyDocuments(target.documents),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    });
    await this.saveCompanies(companies);
    await this.audit('company.updated', { companyId: target.id, shortName: target.shortName }, actor.id);
    return hydrateCompany(target);
  }

  async addCompanyDocument(actor, companyId, input) {
    if (!canManageCompanies(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const companies = normalizeCompanies(await this.loadJson('companies.json', []));
    const target = companies.find((company) => company.id === companyId);
    if (!target) throw new ApiError(404, 'Компания не найдена.');
    assertCanViewCompany(actor, target);
    const upload = normalizeCompanyDocumentUpload(input.file);
    upload.archiveName = companyDocumentArchiveName(upload);
    const googleDrive = await archiveCompanyDocumentToGoogleDrive(upload, target);
    if (googleDrive.status !== 'uploaded') {
      throw new ApiError(503, googleDrive.reason || 'Google Drive недоступен.');
    }
    const document = {
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    };
    target.documents = [...normalizeCompanyDocuments(target.documents), document];
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    await this.saveCompanies(companies);
    await this.audit('company_document.created', {
      companyId: target.id,
      documentId: document.id,
      googleDriveFileId: googleDrive.fileId || '',
    }, actor.id);
    return {
      company: hydrateCompany(target),
      document: sanitizeCompanyDocument(document),
    };
  }

  async deleteCompanyDocument(actor, companyId, documentId) {
    if (!canManageCompanies(actor)) throw new ApiError(403, 'Недостаточно прав.');
    const companies = normalizeCompanies(await this.loadJson('companies.json', []));
    const target = companies.find((company) => company.id === companyId);
    if (!target) throw new ApiError(404, 'Компания не найдена.');
    assertCanViewCompany(actor, target);
    const documents = normalizeCompanyDocuments(target.documents);
    const document = documents.find((item) => item.id === documentId);
    if (!document) throw new ApiError(404, 'Документ не найден.');
    const googleDriveCleanup = await deleteArchivedCompanyDocumentFromGoogleDrive(document.googleDrive);
    if (['failed', 'unavailable'].includes(googleDriveCleanup.status)) {
      throw new ApiError(503, googleDriveCleanup.reason || 'Google Drive не удалил документ.');
    }
    target.documents = documents.filter((item) => item.id !== documentId);
    target.updatedAt = new Date().toISOString();
    target.updatedBy = actor.id;
    await this.saveCompanies(companies);
    await this.audit('company_document.deleted', {
      companyId: target.id,
      documentId: document.id,
      googleDriveFileId: document.googleDrive?.fileId || '',
      googleDriveCleanupStatus: googleDriveCleanup.status,
    }, actor.id);
    return {
      company: hydrateCompany(target),
      document: sanitizeCompanyDocument(document),
      googleDriveCleanup,
    };
  }

  async readAudit(limit = 40) {
    const events = await this.loadJson('audit.json', []);
    return events.slice(-limit).reverse();
  }

  storageStatus() {
    return this.storageWarning;
  }
}

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function maybeAwait(value) {
  return value && typeof value.then === 'function' ? value : Promise.resolve(value);
}

function createStore() {
  if (process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY)) {
    return new SupabaseStore();
  }
  if (process.env.SUPABASE_REQUIRED === 'true') {
    throw new Error('SUPABASE_REQUIRED: configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY before starting.');
  }
  return new Store();
}

function createRequestHandler(store = createStore(), { standardClient = false, healthchecks = false } = {}) {
  const serveStandardClient = standardClient ? require('./standard-client') : null;
  return async (req, res) => {
    setCommonHeaders(res);
    const requestUrl = new URL(req.url, 'http://localhost');

    try {
      if (healthchecks && req.method === 'GET' && requestUrl.pathname === '/health/live') {
        sendJson(res, 200, { ok: true, service: 'crmzona' });
        return;
      }
      if (healthchecks && req.method === 'GET' && requestUrl.pathname === '/health/ready') {
        try {
          const response = await store.supabaseFetch('/rest/v1/app_kv?select=key&limit=0');
          await response.arrayBuffer();
          sendJson(res, 200, { ok: true, database: 'available' });
        } catch {
          sendJson(res, 503, { ok: false, database: 'unavailable' });
        }
        return;
      }
      if (serveStandardClient && serveStandardClient(req, res, requestUrl.pathname)) return;
      if (['/', '/index.html', '/stable.html'].includes(requestUrl.pathname)) {
        serveClientEntry(req, res);
        return;
      }
      if (requestUrl.pathname === '/api/client-part') {
        serveClientPart(req, res);
        return;
      }
      if (req.method === 'GET' && requestUrl.pathname === '/health') {
        sendJson(res, 200, { ok: true, storage: await maybeAwait(store.storageStatus()) });
        return;
      }
      if (requestUrl.pathname.startsWith('/api/')) {
        await handleApi(req, res, requestUrl, store);
        return;
      }
      serveStatic(requestUrl, res);
    } catch (error) {
      handleError(res, store, error);
    }
  };
}

async function handleApi(req, res, requestUrl, store) {
  const pathname = requestUrl.pathname;

  if (req.method === 'GET' && pathname === '/api/db-health') {
    ensureRate(req, 'db-health', 30, 10 * 60 * 1000);
    const checkedAt = new Date().toISOString();
    const probe = { checkedAt, source: 'api/db-health' };

    await store.saveJson('healthcheck.json', probe);

    const [
      users,
      sessions,
      schedules,
      repairs,
      expenses,
      claims,
      development,
      tasks,
      requests,
      companies,
      reports,
      constants,
      audit,
      savedProbe,
      storage,
    ] = await Promise.all([
      store.loadJson('users.json', []),
      store.loadJson('sessions.json', {}),
      store.loadJson('schedules.json', {}),
      store.loadJson('repairs.json', []),
      store.loadJson('expenses.json', []),
      store.loadJson('claims.json', []),
      store.loadJson('development_proposals.json', []),
      store.loadJson('tasks.json', []),
      store.loadJson('requests.json', []),
      store.loadJson('companies.json', []),
      store.loadJson('reports.json', {}),
      store.loadJson('constants.json', DEFAULT_CONSTANTS),
      store.loadJson('audit.json', []),
      store.loadJson('healthcheck.json', null),
      maybeAwait(store.storageStatus()),
    ]);

    const scheduleList = schedules && typeof schedules === 'object'
      ? Object.values(schedules)
      : [];
    const scheduleRows = scheduleList.reduce((sum, schedule) => {
      return sum + (Array.isArray(schedule.rows) ? schedule.rows.length : 0);
    }, 0);

    sendJson(res, 200, {
      ok: true,
      database: {
        read: true,
        write: Boolean(savedProbe && savedProbe.checkedAt === checkedAt),
        checkedAt,
        storage,
        counts: {
          users: Array.isArray(users) ? users.length : 0,
          sessions: sessions && typeof sessions === 'object' ? Object.keys(sessions).length : 0,
          schedules: scheduleList.length,
          scheduleRows,
          repairs: Array.isArray(repairs) ? repairs.length : 0,
          expenses: Array.isArray(expenses) ? expenses.length : 0,
          claims: Array.isArray(claims) ? claims.length : 0,
          development: Array.isArray(development) ? normalizeDevelopmentProposals(development).length : 0,
          tasks: Array.isArray(tasks) ? normalizeTasks(tasks).length : 0,
          requests: Array.isArray(requests) ? normalizeRequests(requests).length : 0,
          companies: Array.isArray(companies) ? normalizeCompanies(companies).length : 0,
          reports: reports && typeof reports === 'object' ? Object.keys(reports).length : 0,
          constants: Array.isArray(constants) ? normalizeConstants(constants).length : 0,
          auditEvents: Array.isArray(audit) ? audit.length : 0,
        },
      },
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/drive-health') {
    ensureRate(req, 'drive-health', 3, 10 * 60 * 1000);
    const result = await runGoogleDriveHealthCheck();
    await store.audit('drive.healthcheck', {
      ok: result.ok,
      status: result.upload?.status || 'unknown',
      cleanupStatus: result.cleanup?.status || '',
      reason: result.upload?.reason || result.error || '',
      config: result.config,
    });
    sendJson(res, result.ok ? 200 : 503, result);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/captcha') {
    ensureRate(req, 'captcha', 30, 10 * 60 * 1000);
    sendJson(res, 200, { captcha: createCaptchaChallenge() });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/register') {
    ensureRate(req, 'register', 6, 10 * 60 * 1000);
    const body = await readJsonBody(req);
    verifyCaptcha(body.captchaToken, body.captchaAnswer);
    const registration = validateRegistration(body, { requireSeparateName: true });
    const password = generatePassword();
    const user = await store.createUser({
      ...registration,
      password,
      role: 'employee',
      allowedSections: [],
      allowedPoints: [],
      allowInitialOwner: false,
    });
    const delivery = await sendPasswordEmail(store, {
      to: user.email,
      fullName: user.fullName,
      password,
      role: user.role,
    });
    await store.audit('email.password_delivery', { userId: user.id, to: user.email, delivery });
    sendJson(res, 201, {
      message: delivery.status === 'sent'
        ? 'Регистрация завершена. Пароль отправлен на email.'
        : 'Регистрация завершена. SMTP недоступен или не настроен, письмо сохранено в локальный outbox.',
      user,
      emailDelivery: publicDelivery(delivery),
      storage: await maybeAwait(store.storageStatus()),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/login') {
    ensureRate(req, 'login', 12, 10 * 60 * 1000);
    const body = await readJsonBody(req);
    const login = normalizeText(body.login || body.email);
    const password = String(body.password || '');
    const user = login.includes('@')
      ? await store.getUserByEmail(login)
      : await store.getUserByPhone(login);

    if (!user || isArchivedUser(user) || !verifyPassword(password, user.password)) {
      await store.audit('auth.login_failed', { login });
      throw new ApiError(401, 'Неверный email/телефон или пароль.');
    }

    const sid = await store.createSession(user.id);
    await store.audit('auth.login_success', { userId: user.id }, user.id);
    sendJson(res, 200, { user: sanitizeUser(user) }, {
      'Set-Cookie': sessionCookie(sid),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/forgot-password') {
    ensureRate(req, 'forgot-password', 5, 10 * 60 * 1000);
    const body = await readJsonBody(req);
    const email = validatePasswordResetEmail(body);
    const user = await store.getUserByEmail(email);
    const genericMessage = 'Если email зарегистрирован, новый пароль отправлен на почту.';

    await store.audit('auth.password_reset_requested', { email });

    if (!user || isArchivedUser(user)) {
      await store.audit('auth.password_reset_unknown_email', { email });
      sendJson(res, 200, {
        ok: true,
        message: genericMessage,
        emailDelivery: null,
        storage: await maybeAwait(store.storageStatus()),
      });
      return;
    }

    const password = generatePassword();
    const delivery = await sendPasswordEmail(store, {
      to: user.email,
      fullName: user.fullName,
      password,
      role: user.role,
      purpose: 'reset',
      requireDelivery: true,
    });
    await store.audit('email.password_reset_delivery', { userId: user.id, to: user.email, delivery }, user.id);
    if (delivery.status !== 'sent') {
      throw new ApiError(503, `Не удалось отправить письмо. Пароль не изменён. ${delivery.reason}`);
    }
    await store.updatePassword(user.id, password);
    await store.deleteUserSessions(user.id);
    sendJson(res, 200, {
      ok: true,
      message: 'Новый пароль отправлен на email.',
      emailDelivery: publicDelivery(delivery),
      storage: await maybeAwait(store.storageStatus()),
    });
    return;
  }

  const auth = await requireAuth(req, store);
  await syncRuntimePointsFromStore(store);

  if (pathname === '/api/surveillance' || pathname.startsWith('/api/surveillance/')) {
    const result = await surveillance.handleRequest({ req, pathname, store, actor: auth.user, readJsonBody,
      canView: hasSectionAccess(auth.user, 'surveillance'), canManage: canManageRetailPoints(auth.user) });
    sendJson(res, 200, result);
    return;
  }

  if (pathname.startsWith('/api/print-forms')) {
    requireSectionAccess(auth.user, 'printForms');
    const result = await printForms.handleRequest({ req, pathname, requestUrl, store, actor: auth.user, readJsonBody, normalizeCompanies });
    sendJson(res, result.status || 200, result.body);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/logout') {
    await store.deleteSession(auth.sessionId);
    await store.audit('auth.logout', { userId: auth.user.id }, auth.user.id);
    sendJson(res, 200, { ok: true }, {
      'Set-Cookie': clearSessionCookie(),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/me') {
    sendJson(res, 200, {
      user: sanitizeUser(auth.user),
      permissions: permissionsFor(auth.user),
      roles: roleOptions(),
      sections: ACCESS_SECTIONS,
      points: visiblePointsFor(auth.user),
      schedulePoints: hasSectionAccess(auth.user, 'schedule') ? visibleSchedulePointsFor(auth.user) : [],
      requestPoints: visibleRequestPointsFor(auth.user),
      repairPoints: hasSectionAccess(auth.user, 'repairs') ? visibleRepairPointsFor(auth.user) : [],
      expensePoints: hasSectionAccess(auth.user, 'expenses') ? visibleExpensePointsFor(auth.user) : [],
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/assistant/status') {
    sendJson(res, 200, { assistant: assistantStatus() });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/assistant/message') {
    ensureRate(req, `assistant:${auth.user.id}`, 20, 10 * 60 * 1000);
    const currentAssistantStatus = assistantStatus();
    if (!currentAssistantStatus.openAiConfigured) {
      throw new ApiError(503, 'AI-помощник не настроен: задайте OPENAI_API_KEY на сервере.');
    }
    const body = await readJsonBody(req);
    const result = await handleAssistantMessage({
      appContext: await buildAssistantContextForUser(store, auth.user),
      message: body.message,
      sessionId: body.sessionId,
      user: auth.user,
    });
    await store.audit('assistant.message', {
      memoryConfigured: result.memory.configured,
      memoryRecallUsed: result.memory.recall.used,
      memoryCaptureStatus: result.memory.capture.status,
      messageLength: String(body.message || '').length,
    }, auth.user.id);
    sendJson(res, 200, result);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/change-password') {
    const body = await readJsonBody(req);
    const currentPassword = String(body.currentPassword || '');
    const newPassword = String(body.newPassword || '');

    if (!verifyPassword(currentPassword, auth.user.password)) {
      throw new ApiError(400, 'Текущий пароль указан неверно.');
    }
    validateNewPassword(newPassword);
    await store.updatePassword(auth.user.id, newPassword);
    sendJson(res, 200, { ok: true, message: 'Пароль обновлен.' });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/points') {
    sendJson(res, 200, {
      points: visiblePointsFor(auth.user),
      schedulePoints: hasSectionAccess(auth.user, 'schedule') ? visibleSchedulePointsFor(auth.user) : [],
      requestPoints: visibleRequestPointsFor(auth.user),
      repairPoints: hasSectionAccess(auth.user, 'repairs') ? visibleRepairPointsFor(auth.user) : [],
      expensePoints: hasSectionAccess(auth.user, 'expenses') ? visibleExpensePointsFor(auth.user) : [],
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/retail-points') {
    requireSectionAccess(auth.user, 'points');
    const users = await store.listUsers();
    sendJson(res, 200, {
      points: await store.listRetailPoints(auth.user),
      canManage: canManageRetailPoints(auth.user),
      paymentMethods: POINT_PAYMENT_METHODS,
      adminOptions: retailPointAdminOptions(users),
      companyOptions: retailPointCompanyOptions(await store.loadJson('companies.json', []), auth.user),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/retail-points') {
    if (!canManageRetailPoints(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const point = await store.createRetailPoint(auth.user, body);
    sendJson(res, 201, { point, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const retailPointMatch = pathname.match(/^\/api\/retail-points\/([^/]+)$/);
  if (req.method === 'PATCH' && retailPointMatch) {
    if (!canManageRetailPoints(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const point = await store.updateRetailPoint(auth.user, retailPointMatch[1], body);
    sendJson(res, 200, { point, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const retailPointDocumentCreateMatch = pathname.match(/^\/api\/retail-points\/([^/]+)\/documents$/);
  if (req.method === 'POST' && retailPointDocumentCreateMatch) {
    if (!canManageRetailPoints(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req, RETAIL_POINT_DOCUMENT_BODY_LIMIT);
    const result = await store.addRetailPointDocument(auth.user, retailPointDocumentCreateMatch[1], body);
    sendJson(res, 201, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const retailPointDocumentDeleteMatch = pathname.match(/^\/api\/retail-points\/([^/]+)\/documents\/([^/]+)$/);
  if (req.method === 'DELETE' && retailPointDocumentDeleteMatch) {
    if (!canManageRetailPoints(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const result = await store.deleteRetailPointDocument(auth.user, retailPointDocumentDeleteMatch[1], retailPointDocumentDeleteMatch[2]);
    sendJson(res, 200, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/companies') {
    requireSectionAccess(auth.user, 'companies');
    sendJson(res, 200, {
      companies: await store.listCompanies(auth.user),
      canManage: canManageCompanies(auth.user),
      points: visiblePointsFor(auth.user),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/companies') {
    if (!canManageCompanies(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const company = await store.createCompany(auth.user, body);
    sendJson(res, 201, { company, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const companyMatch = pathname.match(/^\/api\/companies\/([^/]+)$/);
  if (req.method === 'PATCH' && companyMatch) {
    if (!canManageCompanies(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const company = await store.updateCompany(auth.user, companyMatch[1], body);
    sendJson(res, 200, { company, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const companyDocumentCreateMatch = pathname.match(/^\/api\/companies\/([^/]+)\/documents$/);
  if (req.method === 'POST' && companyDocumentCreateMatch) {
    if (!canManageCompanies(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const result = await store.addCompanyDocument(auth.user, companyDocumentCreateMatch[1], body);
    sendJson(res, 201, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const companyDocumentDeleteMatch = pathname.match(/^\/api\/companies\/([^/]+)\/documents\/([^/]+)$/);
  if (req.method === 'DELETE' && companyDocumentDeleteMatch) {
    if (!canManageCompanies(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const result = await store.deleteCompanyDocument(auth.user, companyDocumentDeleteMatch[1], companyDocumentDeleteMatch[2]);
    sendJson(res, 200, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/constants') {
    if (!canViewConstants(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    sendJson(res, 200, {
      constants: normalizeConstants(await store.loadJson('constants.json', DEFAULT_CONSTANTS)),
      canManage: canManageConstants(auth.user),
    });
    return;
  }

  const constantEntryCreateMatch = pathname.match(/^\/api\/constants\/([^/]+)\/entries$/);
  if (req.method === 'POST' && constantEntryCreateMatch) {
    if (!canManageConstants(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const constants = upsertConstantEntry(
      normalizeConstants(await store.loadJson('constants.json', DEFAULT_CONSTANTS)),
      constantEntryCreateMatch[1],
      body,
      auth.user,
    );
    await store.saveJson('constants.json', constants);
    await store.audit('constants.entry_saved', {
      constantId: constantEntryCreateMatch[1],
      effectiveDate: normalizeText(body.effectiveDate),
    }, auth.user.id);
    sendJson(res, 200, {
      constants,
      storage: await maybeAwait(store.storageStatus()),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/financial-model') {
    requireRole(auth.user, ['owner']);
    const includeForecast = requestUrl.searchParams.get('forecast') === '1';
    const asOf = financialRates.moscowDate();
    let months;
    try { months = financialModel.monthsThrough(requestUrl.searchParams.get('to') || asOf.slice(0, 7), asOf,
      requestUrl.searchParams.get('from') || financialModel.START_MONTH); }
    catch (error) { throw new ApiError(400, error.message); }
    let history = null;
    if (months[0] <= financialHistory.END || includeForecast) {
      const raw = await store.loadJson(financialHistory.KEY, null);
      try { if (raw !== null) history = financialHistory.validateHistory(raw); }
      catch (error) { throw new ApiError(503, error.message); }
    }
    const rates = await financialRates.getRates(store);
    if (months.at(-1) <= financialHistory.END && !includeForecast) {
      const sources = months.map((month) => financialHistory.historicalSource(history, month));
      const model = financialModel.buildFinancialModel({ sources, rates, asOf });
      await store.audit('finance.model_calculated', { from: months[0], to: months.at(-1), source: 'history', months: months.length, rateStatus: rates.status }, auth.user.id);
      sendJson(res, 200, { model }); return;
    }
    const users = (await store.listUsers()).map(sanitizeUser);
    const schedules = await store.loadJson('schedules.json', {});
    const claims = await store.loadJson('claims.json', []);
    const expenses = await store.loadJson('expenses.json', []);
    const rawPoints = await store.loadJson('retail_points.json', []);
    const companies = await store.loadJson('companies.json', []);
    const rawReports = await store.loadJson('reports.json', {});
    if (!rawReports || typeof rawReports !== 'object' || Array.isArray(rawReports)
      || !schedules || typeof schedules !== 'object' || Array.isArray(schedules)
      || ![claims, expenses, rawPoints, companies].every(Array.isArray)) {
      throw new ApiError(503, 'Источники финансовой модели недоступны или повреждены. Расчет не выполнен.');
    }
    const retailPoints = mergeRetailPointSeeds(rawPoints).points;
    const reports = normalizeReports(rawReports);
    const sourceCache = new Map();
    const sourceFor = (month) => {
      if (!sourceCache.has(month)) sourceCache.set(month, month <= financialHistory.END ? financialHistory.historicalSource(history, month) : ({ month, saved: reports.managementReport[month],
        report: buildManagementReport(users, schedules, claims, expenses, retailPoints, companies, reports, month, auth.user) }));
      return sourceCache.get(month);
    };
    const sources = months.map(sourceFor);
    const model = financialModel.buildFinancialModel({ sources, rates, asOf });
    if (includeForecast) {
      model.forecast = financialForecast.buildFinancialForecast({ sources: financialForecast.BASE_MONTHS.map(sourceFor), rates, asOf });
      await store.audit('finance.forecast_calculated', { years: [2027, 2028], baseMonths: financialForecast.BASE_MONTHS,
        expenseFactors: [1.05, 1.1025], companyCount: 6, salaryIndexed: true }, auth.user.id);
    }
    await store.audit('finance.model_calculated', { from: months[0], to: months.at(-1), months: months.length, rateStatus: rates.status }, auth.user.id);
    sendJson(res, 200, { model });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/reports') {
    requireSectionAccess(auth.user, 'reports');
    sendJson(res, 200, {
      reports: reportDirectoryForUser(auth.user),
      canManage: canManageReports(auth.user),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/reports/admin-payroll') {
    requireReportAccess(auth.user, 'admin-payroll');
    const month = normalizeReportMonth(requestUrl.searchParams.get('month'));
    const users = (await store.listUsers()).map(sanitizeUser);
    const reports = normalizeReports(await store.loadJson('reports.json', {}));
    const claims = normalizeClaims(await store.loadJson('claims.json', []));
    sendJson(res, 200, {
      report: buildAdminPayrollReport(users, reports, month, claims, auth.user),
      canManage: canManageReports(auth.user),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/reports/employee-payroll') {
    requireReportAccess(auth.user, 'employee-payroll');
    const month = normalizeReportMonth(requestUrl.searchParams.get('month'));
    const users = (await store.listUsers()).map(sanitizeUser);
    const schedules = await store.loadJson('schedules.json', {});
    const claims = normalizeClaims(await store.loadJson('claims.json', []));
    sendJson(res, 200, {
      report: buildEmployeePayrollReport(users, schedules, claims, month, auth.user),
      canManage: canManageReports(auth.user) && canManageAllSchedule(auth.user),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reports/employee-payroll') {
    requireReportAccess(auth.user, 'employee-payroll');
    if (!canManageReports(auth.user) || !canManageAllSchedule(auth.user)) {
      throw new ApiError(403, 'Недостаточно прав для изменения аванса.');
    }
    const body = await readJsonBody(req);
    const month = normalizeReportMonth(body.month);
    const users = (await store.listUsers()).map(sanitizeUser);
    const claims = normalizeClaims(await store.loadJson('claims.json', []));
    const schedules = await store.loadJson('schedules.json', {});
    applyEmployeePayrollAdvances(schedules, users, month, body.rows, auth.user);
    await store.saveJson('schedules.json', schedules);
    await store.audit('reports.employee_advances_saved', { month, rows: body.rows.length }, auth.user.id);
    sendJson(res, 200, {
      report: buildEmployeePayrollReport(users, schedules, claims, month, auth.user),
      storage: await maybeAwait(store.storageStatus()),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/reports/expense-report') {
    requireReportAccess(auth.user, 'expense-report');
    const month = normalizeReportMonth(requestUrl.searchParams.get('month'));
    const users = (await store.listUsers()).map(sanitizeUser);
    const expenses = await store.loadJson('expenses.json', []);
    sendJson(res, 200, {
      report: buildExpenseReport(users, expenses, month, auth.user),
      canManage: canManageReports(auth.user),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/reports/runner-report') {
    requireReportAccess(auth.user, 'runner-report');
    const month = normalizeReportMonth(requestUrl.searchParams.get('month'));
    const users = (await store.listUsers()).map(sanitizeUser);
    const schedules = await store.loadJson('schedules.json', {});
    sendJson(res, 200, {
      report: buildRunnerReport(users, schedules, month, auth.user),
      canManage: canManageReports(auth.user),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/reports/management-report') {
    requireReportAccess(auth.user, 'management-report');
    const month = normalizeReportMonth(requestUrl.searchParams.get('month'));
    const users = (await store.listUsers()).map(sanitizeUser);
    const schedules = await store.loadJson('schedules.json', {});
    const claims = normalizeClaims(await store.loadJson('claims.json', []));
    const expenses = await store.loadJson('expenses.json', []);
    // Report permission does not grant access to the underlying directories or their credentials.
    const retailPoints = mergeRetailPointSeeds(await store.loadJson('retail_points.json', [])).points;
    const companies = await store.loadJson('companies.json', []);
    const reports = normalizeReports(await store.loadJson('reports.json', {}));
    sendJson(res, 200, {
      report: buildManagementReport(users, schedules, claims, expenses, retailPoints, companies, reports, month, auth.user),
      canManage: canManageReports(auth.user),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reports/admin-payroll') {
    if (!canManageReports(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    requireReportAccess(auth.user, 'admin-payroll');
    const month = normalizeReportMonth(body.month);
    const users = (await store.listUsers()).map(sanitizeUser);
    const reports = normalizeReports(await store.loadJson('reports.json', {}));
    const claims = normalizeClaims(await store.loadJson('claims.json', []));
    reports.adminPayroll[month] = {
      updatedAt: new Date().toISOString(),
      rows: normalizeAdminPayrollManualRowsForSave(
        body.rows || [],
        adminClaimFinesForMonth(users, claims, month),
      ),
    };
    await store.saveJson('reports.json', reports);
    await store.audit('reports.admin_payroll_saved', { month }, auth.user.id);
    sendJson(res, 200, {
      report: buildAdminPayrollReport(users, reports, month, claims, auth.user),
      storage: await maybeAwait(store.storageStatus()),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reports/management-report') {
    if (auth.user.role !== 'owner') throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    requireReportAccess(auth.user, 'management-report');
    const month = normalizeReportMonth(body.month);
    const users = (await store.listUsers()).map(sanitizeUser);
    const schedules = await store.loadJson('schedules.json', {});
    const claims = normalizeClaims(await store.loadJson('claims.json', []));
    const expenses = await store.loadJson('expenses.json', []);
    const retailPoints = await maybeAwait(store.listRetailPoints(auth.user));
    const companies = await maybeAwait(store.listCompanies(auth.user));
    const reports = normalizeReports(await store.loadJson('reports.json', {}));
    const previousRows = reports.managementReport[month]?.rows || {};
    reports.managementReport[month] = {
      updatedAt: new Date().toISOString(),
      rows: normalizeManagementReportManualRowsForSave(body.rows || [], previousRows, auth.user),
    };
    await store.saveJson('reports.json', reports);
    await store.audit('reports.management_report_saved', { month }, auth.user.id);
    sendJson(res, 200, {
      report: buildManagementReport(users, schedules, claims, expenses, retailPoints, companies, reports, month, auth.user),
      storage: await maybeAwait(store.storageStatus()),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/users') {
    requireSectionAccess(auth.user, 'employees');
    const users = (await store.listUsers()).map((user) => ({
      ...sanitizeUser(user),
      ...(canManageUsers(auth.user) ? { employmentDetails: printForms.normalizeEmploymentDetails(user.employmentDetails) } : {}),
    }));
    sendJson(res, 200, {
      users,
      roles: employeeRoleOptions(),
      documentTypes: EMPLOYEE_DOCUMENT_TYPES,
      sections: ACCESS_SECTIONS,
      reports: assignableReportDirectory(),
      points: visiblePointsFor(auth.user),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/users') {
    if (!canManageUsers(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const employee = scopeEmployeeAccessForActor(auth.user, validateEmployeeRecord(body));
    assertCanGrantAccess(auth.user, employee);
    const password = generatePassword();
    const user = await store.createUser({ ...employee, password });
    const delivery = await sendPasswordEmail(store, {
      to: user.email,
      fullName: user.fullName,
      password,
      role: user.role,
    });
    await store.audit('employee.created', { userId: user.id, email: user.email, delivery }, auth.user.id);
    sendJson(res, 201, {
      user,
      emailDelivery: publicDelivery(delivery),
      storage: await maybeAwait(store.storageStatus()),
      message: delivery.status === 'sent'
        ? 'Сотрудник добавлен. Пароль отправлен на email.'
        : 'Сотрудник добавлен. SMTP недоступен или не настроен, письмо сохранено в локальный outbox.',
    });
    return;
  }

  const userPasswordResetMatch = pathname.match(/^\/api\/users\/([^/]+)\/password-reset$/);
  if (req.method === 'POST' && userPasswordResetMatch) {
    const result = await resetUserPasswordAsOwner(store, auth.user, userPasswordResetMatch[1]);
    sendJson(res, 200, {
      ...result,
      emailDelivery: publicDelivery(result.emailDelivery),
      storage: await maybeAwait(store.storageStatus()),
      message: result.emailDelivery.status === 'sent'
        ? 'Пароль сброшен и отправлен на email сотрудника.'
        : 'Пароль сброшен. SMTP недоступен или не настроен, письмо сохранено в локальный outbox.',
    });
    return;
  }

  const userArchiveMatch = pathname.match(/^\/api\/users\/([^/]+)\/archive$/);
  if (req.method === 'PATCH' && userArchiveMatch) {
    if (!canManageUsers(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const user = await archiveUserInStore(store, auth.user, userArchiveMatch[1], body.archived);
    sendJson(res, 200, { user, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
  if (req.method === 'PATCH' && userMatch) {
    if (!canManageUsers(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const updated = await store.updateUser(auth.user, userMatch[1], body);
    const saved = (await store.listUsers()).find((user) => user.id === userMatch[1]);
    sendJson(res, 200, { user: { ...updated, employmentDetails: printForms.normalizeEmploymentDetails(saved?.employmentDetails) }, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  if (req.method === 'DELETE' && userMatch) {
    if (!canManageUsers(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const deleted = await store.deleteUser(auth.user, userMatch[1]);
    sendJson(res, 200, { user: deleted, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const userDocumentCreateMatch = pathname.match(/^\/api\/users\/([^/]+)\/documents$/);
  if (req.method === 'POST' && userDocumentCreateMatch) {
    if (!canManageUsers(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const result = await store.addEmployeeDocument(auth.user, userDocumentCreateMatch[1], body);
    sendJson(res, 201, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const userDocumentFileMatch = pathname.match(/^\/api\/users\/([^/]+)\/documents\/([^/]+)\/file$/);
  if (req.method === 'GET' && userDocumentFileMatch) {
    if (!canManageUsers(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const result = await store.getEmployeeDocumentFile(auth.user, userDocumentFileMatch[1], userDocumentFileMatch[2]);
    res.writeHead(200, {
      'Content-Type': result.mimeType,
      'Content-Length': result.buffer.length,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(result.fileName)}`,
      'Cache-Control': 'private, max-age=300',
    });
    res.end(result.buffer);
    return;
  }

  const userDocumentDeleteMatch = pathname.match(/^\/api\/users\/([^/]+)\/documents\/([^/]+)$/);
  if (req.method === 'DELETE' && userDocumentDeleteMatch) {
    if (!canManageUsers(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const result = await store.deleteEmployeeDocument(auth.user, userDocumentDeleteMatch[1], userDocumentDeleteMatch[2]);
    sendJson(res, 200, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const roleMatch = pathname.match(/^\/api\/users\/([^/]+)\/role$/);
  if (req.method === 'PATCH' && roleMatch) {
    if (!canManageUsers(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const updated = await store.updateUserRole(auth.user, roleMatch[1], body.role);
    sendJson(res, 200, { user: updated });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/audit') {
    requireRole(auth.user, ['owner']);
    const limit = Math.min(100, Math.max(1, Number(requestUrl.searchParams.get('limit') || 40)));
    sendJson(res, 200, { events: await store.readAudit(limit) });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/tasks') {
    requireSectionAccess(auth.user, 'tasks');
    const users = await store.listUsers();
    sendJson(res, 200, {
      tasks: await store.listTasks(auth.user),
      canCreate: canCreateTasks(auth.user),
      canManage: canManageTasks(auth.user),
      priorities: TASK_PRIORITIES,
      assigneeOptions: taskAssigneeOptions(users),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/tasks') {
    requireSectionAccess(auth.user, 'tasks');
    const body = await readJsonBody(req);
    const task = await store.createTask(auth.user, body);
    sendJson(res, 201, {
      task,
      emailDelivery: task.emailDelivery,
      storage: await maybeAwait(store.storageStatus()),
    });
    return;
  }

  const taskAttachmentFileMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/attachments\/([^/]+)\/file$/);
  if (req.method === 'GET' && taskAttachmentFileMatch) {
    requireSectionAccess(auth.user, 'tasks');
    const file = await store.getTaskAttachmentFile(auth.user, taskAttachmentFileMatch[1], taskAttachmentFileMatch[2]);
    sendBinary(res, 200, file.buffer, {
      'Content-Type': file.mimeType,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      'Cache-Control': 'private, max-age=300',
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/requests') {
    if (!canViewRequests(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    sendJson(res, 200, {
      requests: await store.listRequests(auth.user),
      canCreate: canCreateRequests(auth.user),
      canManage: canManageRequests(auth.user),
      points: visibleRequestPointsFor(auth.user),
      priorities: REQUEST_PRIORITIES,
      types: REQUEST_TYPES,
      statuses: REQUEST_STATUSES,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/requests') {
    if (!canCreateRequests(auth.user)) throw new ApiError(403, 'Нет доступных торговых точек для создания заявки.');
    const body = await readJsonBody(req);
    const request = await store.createRequest(auth.user, body);
    sendJson(res, 201, { request, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const requestMatch = pathname.match(/^\/api\/requests\/([^/]+)$/);
  if (req.method === 'PATCH' && requestMatch) {
    if (!canManageRequests(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const request = await store.updateRequest(auth.user, requestMatch[1], body);
    sendJson(res, 200, { request, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  if (req.method === 'DELETE' && requestMatch) {
    if (!canManageRequests(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const result = await store.deleteRequest(auth.user, requestMatch[1]);
    sendJson(res, 200, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const requestAttachmentFileMatch = pathname.match(/^\/api\/requests\/([^/]+)\/attachments\/([^/]+)\/file$/);
  if (req.method === 'GET' && requestAttachmentFileMatch) {
    if (!canViewRequests(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const file = await store.getRequestAttachmentFile(auth.user, requestAttachmentFileMatch[1], requestAttachmentFileMatch[2]);
    sendBinary(res, 200, file.buffer, {
      'Content-Type': file.mimeType,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      'Cache-Control': 'private, max-age=300',
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/repairs') {
    requireSectionAccess(auth.user, 'repairs');
    sendJson(res, 200, {
      repairs: await store.listRepairs(auth.user),
      canManage: canManageRepairs(auth.user),
      canCreate: canCreateRepairs(auth.user),
      canDelete: canDeleteRepairs(auth.user),
      statuses: REPAIR_STATUSES,
      priorities: REPAIR_PRIORITIES,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/repairs') {
    requireSectionAccess(auth.user, 'repairs');
    const body = await readJsonBody(req);
    const repair = await store.createRepair(auth.user, body);
    sendJson(res, 201, { repair, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const repairMatch = pathname.match(/^\/api\/repairs\/([^/]+)$/);
  if (req.method === 'PATCH' && repairMatch) {
    if (!canManageRepairs(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const repair = await store.updateRepair(auth.user, repairMatch[1], body);
    sendJson(res, 200, { repair, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  if (req.method === 'DELETE' && repairMatch) {
    if (!canDeleteRepairs(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const result = await store.deleteRepair(auth.user, repairMatch[1]);
    sendJson(res, 200, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const repairAttachmentFileMatch = pathname.match(/^\/api\/repairs\/([^/]+)\/attachments\/([^/]+)\/file$/);
  if (req.method === 'GET' && repairAttachmentFileMatch) {
    requireSectionAccess(auth.user, 'repairs');
    const file = await store.getRepairAttachmentFile(auth.user, repairAttachmentFileMatch[1], repairAttachmentFileMatch[2]);
    sendBinary(res, 200, file.buffer, {
      'Content-Type': file.mimeType,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      'Cache-Control': 'private, max-age=300',
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/expenses') {
    requireSectionAccess(auth.user, 'expenses');
    sendJson(res, 200, {
      expenses: await store.listExpenses(auth.user),
      canManage: canManageExpenses(auth.user),
      paymentMethods: EXPENSE_PAYMENT_METHODS,
      expenseTypes: EXPENSE_TYPES,
      points: visibleExpensePointsFor(auth.user),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/expenses') {
    requireSectionAccess(auth.user, 'expenses');
    const body = await readJsonBody(req);
    const expense = await store.createExpense(auth.user, body);
    sendJson(res, 201, { expense, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const expenseMatch = pathname.match(/^\/api\/expenses\/([^/]+)$/);
  if (req.method === 'DELETE' && expenseMatch) {
    requireSectionAccess(auth.user, 'expenses');
    const deleted = await store.deleteExpense(auth.user, expenseMatch[1]);
    sendJson(res, 200, { expense: deleted, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const receiptMatch = pathname.match(/^\/api\/receipts\/([^/]+)$/);
  if (req.method === 'GET' && receiptMatch) {
    requireSectionAccess(auth.user, 'expenses');
    const receiptId = receiptMatch[1];
    const expense = await store.getExpenseByReceiptId(auth.user, receiptId);
    if (!expense) throw new ApiError(404, 'Чек не найден.');
    requireExpensePointAccess(auth.user, expense.pointId);
    const file = await store.readReceiptFile(expense.receipt);
    sendBinary(res, 200, file.buffer, {
      'Content-Type': file.mimeType,
      'Content-Disposition': `inline; filename="${encodeURIComponent(file.fileName)}"`,
      'Cache-Control': 'private, max-age=300',
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/claims') {
    requireSectionAccess(auth.user, 'claims');
    const users = await store.listUsers();
    const canViewCompany = canViewClaimCompany(auth.user);
    sendJson(res, 200, {
      claims: await store.listClaims(auth.user),
      canManage: canManageClaims(auth.user),
      canViewCompany,
      statuses: CLAIM_STATUSES,
      companyOptions: canViewCompany ? retailPointCompanyOptions(await store.loadJson('companies.json', [])) : [],
      points: visibleClaimPointsFor(auth.user),
      employeeOptions: claimEmployeeOptions(auth.user, users),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/claims') {
    requireSectionAccess(auth.user, 'claims');
    const body = await readJsonBody(req);
    const claim = await store.createClaim(auth.user, body);
    sendJson(res, 201, { claim, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const claimMatch = pathname.match(/^\/api\/claims\/([^/]+)$/);
  if (req.method === 'PATCH' && claimMatch) {
    requireSectionAccess(auth.user, 'claims');
    const body = await readJsonBody(req);
    const claim = await store.updateClaim(auth.user, claimMatch[1], body);
    sendJson(res, 200, { claim, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  if (req.method === 'DELETE' && claimMatch) {
    requireSectionAccess(auth.user, 'claims');
    const claim = await store.deleteClaim(auth.user, claimMatch[1]);
    sendJson(res, 200, { claim, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const claimAttachmentFileMatch = pathname.match(/^\/api\/claims\/([^/]+)\/attachments\/([^/]+)\/file$/);
  if (req.method === 'GET' && claimAttachmentFileMatch) {
    requireSectionAccess(auth.user, 'claims');
    const file = await store.getClaimAttachmentFile(auth.user, claimAttachmentFileMatch[1], claimAttachmentFileMatch[2]);
    sendBinary(res, 200, file.buffer, {
      'Content-Type': file.mimeType,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      'Cache-Control': 'private, max-age=300',
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/development') {
    if (!canViewDevelopment(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    sendJson(res, 200, {
      proposals: await store.listDevelopmentProposals(auth.user),
      statuses: DEVELOPMENT_STATUSES,
      canCreate: canCreateDevelopmentProposal(auth.user),
      canManage: canManageDevelopment(auth.user),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/development') {
    if (!canCreateDevelopmentProposal(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const proposal = await store.createDevelopmentProposal(auth.user, body);
    sendJson(res, 201, { proposal, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const developmentMatch = pathname.match(/^\/api\/development\/([^/]+)$/);
  if (req.method === 'PATCH' && developmentMatch) {
    if (!canManageDevelopment(auth.user)) throw new ApiError(403, 'Только владелец может менять статус и ТЗ предложения.');
    const body = await readJsonBody(req);
    const proposal = await store.updateDevelopmentProposal(auth.user, developmentMatch[1], body);
    sendJson(res, 200, { proposal, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  if (req.method === 'DELETE' && developmentMatch) {
    if (!canViewDevelopment(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const result = await store.deleteDevelopmentProposal(auth.user, developmentMatch[1]);
    sendJson(res, 200, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const developmentAttachmentCreateMatch = pathname.match(/^\/api\/development\/([^/]+)\/attachments$/);
  if (req.method === 'POST' && developmentAttachmentCreateMatch) {
    if (!canViewDevelopment(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const body = await readJsonBody(req);
    const result = await store.addDevelopmentAttachment(auth.user, developmentAttachmentCreateMatch[1], body);
    sendJson(res, 201, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  const developmentAttachmentFileMatch = pathname.match(/^\/api\/development\/([^/]+)\/attachments\/([^/]+)\/file$/);
  if (req.method === 'GET' && developmentAttachmentFileMatch) {
    if (!canViewDevelopment(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const file = await store.getDevelopmentAttachmentFile(auth.user, developmentAttachmentFileMatch[1], developmentAttachmentFileMatch[2]);
    sendBinary(res, 200, file.buffer, {
      'Content-Type': file.mimeType,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      'Cache-Control': 'private, max-age=300',
    });
    return;
  }

  const developmentAttachmentDeleteMatch = pathname.match(/^\/api\/development\/([^/]+)\/attachments\/([^/]+)$/);
  if (req.method === 'DELETE' && developmentAttachmentDeleteMatch) {
    if (!canViewDevelopment(auth.user)) throw new ApiError(403, 'Недостаточно прав.');
    const result = await store.deleteDevelopmentAttachment(auth.user, developmentAttachmentDeleteMatch[1], developmentAttachmentDeleteMatch[2]);
    sendJson(res, 200, { ...result, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/schedule') {
    requireSectionAccess(auth.user, 'schedule');
    const pointId = requestUrl.searchParams.get('pointId');
    const month = requestUrl.searchParams.get('month');
    const schedule = await store.getSchedule(pointId, month, auth.user);
    sendJson(res, 200, {
      schedule,
      canEdit: canEditSchedule(auth.user),
      canManageAll: canManageAllSchedule(auth.user),
      canViewFinancials: canViewScheduleFinancials(auth.user),
      employeeOptions: schedule.employeeOptions,
      runnerOptions: schedule.runnerOptions,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/schedule') {
    requireSectionAccess(auth.user, 'schedule');
    const body = await readJsonBody(req);
    const schedule = await store.saveSchedule(auth.user, body.pointId, body.month, body.rows, body.removedEmployeeIds);
    sendJson(res, 200, { schedule, storage: await maybeAwait(store.storageStatus()) });
    return;
  }

  throw new ApiError(404, 'Маршрут не найден.');
}

function serveStatic(requestUrl, res) {
  const requested = ['/', '/index.html'].includes(requestUrl.pathname) ? '/stable.html' : requestUrl.pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(requested);
  } catch {
    throw new ApiError(400, 'Некорректный адрес файла.');
  }

  const filePath = path.resolve(PUBLIC_DIR, `.${decoded}`);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    throw new ApiError(403, 'Доступ запрещен.');
  }

  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new ApiError(404, 'Файл не найден.');
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
}

function setCommonHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    // Only the small, self-contained connection check and startup styles may run inline.
    "script-src 'self' 'sha256-8X3qgz+QMgt68t0yrXYTxLMmJ5Xbbdk6KAHFXeaAjAE=' " + clientCsp.scripts.join(' '),
    "style-src 'self' 'sha256-6ZlfKGunbVpn/k9o3z9vGlswOq3SNSuvNBG4/J0nb44=' 'sha256-1z01A6vtMMLq3nXkwKhNAMbiE/GI828UhW6pAFs/Py4=' " + clientCsp.styles.join(' '),
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; '));
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendBinary(res, status, buffer, extraHeaders = {}) {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(buffer);
}

function handleError(res, store, error) {
  const status = error instanceof ApiError
    ? error.status
    : Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
      ? error.status
      : 500;
  if (status >= 500) {
    store.audit('http.error', { message: error.message, stack: error.stack });
  }
  sendJson(res, status, {
    error: error.message || 'Внутренняя ошибка сервера.',
    details: error.details,
  });
}

function readJsonBody(req, limitBytes = BODY_LIMIT_BYTES) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (Buffer.byteLength(raw, 'utf8') > limitBytes) {
        reject(new ApiError(413, 'Слишком большой запрос.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new ApiError(400, 'Некорректный JSON.'));
      }
    });
    req.on('error', reject);
  });
}

async function requireAuth(req, store) {
  const cookies = parseCookies(req.headers.cookie || '');
  const sessionId = cookies.session;
  const session = await store.getSession(sessionId);
  const user = session ? await store.getUserById(session.userId) : null;

  if (!session || !user || isArchivedUser(user)) {
    if (session && isArchivedUser(user)) {
      await store.deleteSession(sessionId);
    }
    throw new ApiError(401, 'Требуется вход.');
  }
  return { sessionId, session, user };
}

function requireRole(user, roles) {
  if (!roles.includes(user.role)) {
    throw new ApiError(403, 'Недостаточно прав.');
  }
}

function permissionsFor(user) {
  const sections = visibleSectionIds(user);
  const points = visiblePointsFor(user);
  return {
    canEditSchedule: canEditSchedule(user),
    canManageAllSchedule: canManageAllSchedule(user),
    canViewScheduleFinancials: canViewScheduleFinancials(user),
    canManageRepairs: canManageRepairs(user),
    canDeleteRepairs: canDeleteRepairs(user),
    canCreateRepairs: canCreateRepairs(user),
    canManageExpenses: canManageExpenses(user),
    canManageClaims: canManageClaims(user),
    canViewClaimCompany: canViewClaimCompany(user),
    canManageRetailPoints: canManageRetailPoints(user),
    canManageCompanies: canManageCompanies(user),
    canManageReports: canManageReports(user),
    canManageConstants: canManageConstants(user),
    canManageTasks: canManageTasks(user),
    canUseAssistant: Boolean(user?.id),
    canCreateTasks: canCreateTasks(user),
    canCreateRequests: canCreateRequests(user),
    canManageRequests: canManageRequests(user),
    canCreateDevelopmentProposals: canCreateDevelopmentProposal(user),
    canManageDevelopment: canManageDevelopment(user),
    canViewSchedule: hasSectionAccess(user, 'schedule'),
    canViewReports: hasSectionAccess(user, 'reports'),
    canViewFinancialModel: user.role === 'owner',
    canViewPrintForms: hasSectionAccess(user, 'printForms'),
    canViewSurveillance: hasSectionAccess(user, 'surveillance'),
    canViewConstants: canViewConstants(user),
    canViewTasks: hasSectionAccess(user, 'tasks'),
    canViewRequests: canViewRequests(user),
    canViewRepairs: hasSectionAccess(user, 'repairs'),
    canViewExpenses: hasSectionAccess(user, 'expenses'),
    canViewClaims: hasSectionAccess(user, 'claims'),
    canViewDevelopment: canViewDevelopment(user),
    canViewRetailPoints: hasSectionAccess(user, 'points'),
    canViewCompanies: hasSectionAccess(user, 'companies'),
    canManageRoles: canManageUsers(user),
    canViewUsers: hasSectionAccess(user, 'employees'),
    canViewAudit: user.role === 'owner',
    allowedSections: sections,
    allowedPoints: points.map((point) => point.id),
    allowedReports: effectiveAllowedReports(user),
  };
}

async function buildAssistantContextForUser(store, user) {
  const permissions = permissionsFor(user);
  const context = {
    generatedAt: new Date().toISOString(),
    currentUser: assistantUserSummary(user),
    permissions: {
      allowedSections: permissions.allowedSections,
      allowedPoints: permissions.allowedPoints,
      allowedReports: permissions.allowedReports,
      canViewSchedule: permissions.canViewSchedule,
      canViewReports: permissions.canViewReports,
      canViewTasks: permissions.canViewTasks,
      canViewRequests: permissions.canViewRequests,
      canViewRepairs: permissions.canViewRepairs,
      canViewExpenses: permissions.canViewExpenses,
      canViewClaims: permissions.canViewClaims,
      canViewDevelopment: permissions.canViewDevelopment,
      canViewRetailPoints: permissions.canViewRetailPoints,
      canViewCompanies: permissions.canViewCompanies,
      canViewUsers: permissions.canViewUsers,
    },
    visiblePoints: visiblePointsFor(user).map(assistantPointSummary),
    schedulePoints: permissions.canViewSchedule ? visibleSchedulePointsFor(user).map(assistantPointSummary) : [],
    counts: {},
    unavailable: [],
  };

  const collect = async (name, loader, mapper, limit = 12) => {
    try {
      const source = await maybeAwait(loader());
      const rows = Array.isArray(source) ? source : [];
      context.counts[name] = rows.length;
      context[name] = rows.slice(0, limit).map(mapper);
    } catch (error) {
      context.unavailable.push({ section: name, reason: error.message });
    }
  };

  if (permissions.canViewUsers) {
    await collect('employees', () => store.listUsers(), assistantUserSummary, 40);
  }
  if (permissions.canViewRetailPoints) {
    await collect('retailPoints', () => store.listRetailPoints(user), assistantRetailPointSummary, 30);
  }
  if (permissions.canViewCompanies) {
    await collect('companies', () => store.listCompanies(user), assistantCompanySummary, 30);
  }
  if (permissions.canViewTasks) {
    await collect('tasks', () => store.listTasks(user), assistantTaskSummary, 15);
  }
  if (permissions.canViewRequests) {
    await collect('requests', () => store.listRequests(user), assistantRequestSummary, 15);
  }
  if (permissions.canViewDevelopment) {
    await collect('development', () => store.listDevelopmentProposals(user), assistantDevelopmentSummary, 15);
  }
  if (permissions.canViewRepairs) {
    await collect('repairs', () => store.listRepairs(user), assistantRepairSummary, 15);
  }
  if (permissions.canViewExpenses) {
    await collect('expenses', () => store.listExpenses(user), assistantExpenseSummary, 15);
  }
  if (permissions.canViewClaims) {
    await collect('claims', () => store.listClaims(user), assistantClaimSummary, 15);
  }
  if (permissions.canViewReports) {
    const reports = reportDirectoryForUser(user);
    context.counts.reports = reports.length;
    context.reports = reports;
  }
  if (permissions.canViewSchedule) {
    await collectAssistantSchedules(context, store, user);
  }

  return {
    text: JSON.stringify(context, null, 2),
    meta: {
      generatedAt: context.generatedAt,
      counts: context.counts,
      unavailable: context.unavailable,
    },
  };
}

async function collectAssistantSchedules(context, store, user) {
  try {
    const schedules = await maybeAwait(store.loadJson('schedules.json', {}));
    const allowedPointIds = new Set(visibleSchedulePointsFor(user).map((point) => point.id));
    const rows = Object.values(schedules && typeof schedules === 'object' ? schedules : {})
      .filter((schedule) => schedule && allowedPointIds.has(normalizeText(schedule.pointId)))
      .sort((left, right) => new Date(right.updatedAt || 0).getTime() - new Date(left.updatedAt || 0).getTime());
    context.counts.schedules = rows.length;
    context.schedules = rows.slice(0, 8).map((schedule) => assistantScheduleSummary(schedule, user));
  } catch (error) {
    context.unavailable.push({ section: 'schedules', reason: error.message });
  }
}

function assistantUserSummary(user) {
  return {
    id: normalizeText(user?.id),
    fullName: normalizeText(user?.fullName),
    role: normalizeText(user?.role),
    roleLabel: ROLE_LABELS[user?.role] || normalizeText(user?.roleLabel),
    position: normalizeText(user?.position),
    allowedSections: normalizeAllowedSections(user?.allowedSections || []),
    allowedPoints: normalizeAllowedPoints(user?.allowedPoints || []),
  };
}

function assistantPointSummary(point) {
  return {
    id: normalizeText(point?.id),
    name: normalizeText(point?.name),
  };
}

function assistantRetailPointSummary(point) {
  return {
    id: normalizeText(point?.id),
    name: normalizeText(point?.name),
    address: assistantShortText(point?.address, 220),
    landlord: assistantShortText(point?.landlord, 160),
    legalEntity: assistantShortText(point?.legalEntity, 160),
    rentCost: normalizeText(point?.rentCost),
    ownerName: assistantShortText(point?.ownerName, 160),
    phone: normalizeText(point?.phone),
    email: normalizeText(point?.email),
    curatorAdminName: normalizeText(point?.curatorAdminName),
    comment: assistantShortText(point?.comment, 280),
    internet: {
      provider: assistantShortText(point?.internet?.provider, 120),
      payment: normalizeText(point?.internet?.payment),
      contractNumber: assistantShortText(point?.internet?.contractNumber, 120),
      contractHolder: assistantShortText(point?.internet?.contractHolder, 120),
      tariff: assistantShortText(point?.internet?.tariff, 120),
    },
    video: {
      operator: assistantShortText(point?.video?.operator, 120),
      camerasCount: normalizeText(point?.video?.camerasCount),
      contractNumber: assistantShortText(point?.video?.contractNumber, 120),
      contractHolder: assistantShortText(point?.video?.contractHolder, 120),
      tariff: assistantShortText(point?.video?.tariff, 120),
    },
    updatedAt: normalizeText(point?.updatedAt),
  };
}

function assistantCompanySummary(company) {
  const pointIds = Array.isArray(company?.pointIds) ? company.pointIds : [];
  return {
    id: normalizeText(company?.id),
    name: assistantShortText(company?.name, 220),
    shortName: assistantShortText(company?.shortName, 120),
    inn: normalizeText(company?.inn),
    ogrnip: normalizeText(company?.ogrnip),
    director: assistantShortText(company?.director, 160),
    phone: normalizeText(company?.phone),
    email: normalizeText(company?.email),
    pointIds,
    points: pointIds.map(pointName).filter(Boolean),
    updatedAt: normalizeText(company?.updatedAt),
  };
}

function assistantTaskSummary(task) {
  return {
    id: normalizeText(task?.id),
    title: assistantShortText(task?.title, 160),
    priority: normalizeText(task?.priority),
    priorityLabel: normalizeText(task?.priorityLabel),
    deadline: normalizeText(task?.deadline),
    assigneeName: normalizeText(task?.assigneeName),
    createdByName: normalizeText(task?.createdByName),
    createdAt: normalizeText(task?.createdAt),
    updatedAt: normalizeText(task?.updatedAt),
    description: assistantShortText(task?.description, 360),
  };
}

function assistantRequestSummary(request) {
  return {
    id: normalizeText(request?.id),
    number: request?.number || 0,
    date: normalizeText(request?.date),
    pointName: normalizeText(request?.pointName || pointName(request?.pointId)),
    urgencyLabel: normalizeText(request?.urgencyLabel),
    typeLabel: normalizeText(request?.typeLabel),
    statusLabel: normalizeText(request?.statusLabel),
    title: assistantShortText(request?.title, 160),
    description: assistantShortText(request?.description, 360),
    createdByName: normalizeText(request?.createdByName),
    updatedAt: normalizeText(request?.updatedAt),
  };
}

function assistantDevelopmentSummary(proposal) {
  return {
    id: normalizeText(proposal?.id),
    title: assistantShortText(proposal?.title, 180),
    status: normalizeText(proposal?.status),
    statusLabel: normalizeText(proposal?.statusLabel),
    createdByName: normalizeText(proposal?.createdByName),
    createdAt: normalizeText(proposal?.createdAt),
    updatedAt: normalizeText(proposal?.updatedAt),
    description: assistantShortText(proposal?.description, 420),
    ownerComment: assistantShortText(proposal?.ownerComment, 300),
  };
}

function assistantRepairSummary(repair) {
  return {
    id: normalizeText(repair?.id),
    pointName: normalizeText(repair?.pointName || pointName(repair?.pointId)),
    title: assistantShortText(repair?.title, 160),
    priorityLabel: normalizeText(repair?.priorityLabel || repairPriorityLabel(repair?.priority)),
    statusLabel: normalizeText(repair?.statusLabel || repairStatusLabel(repair?.status)),
    description: assistantShortText(repair?.description, 360),
    createdByName: normalizeText(repair?.createdByName),
    updatedAt: normalizeText(repair?.updatedAt),
  };
}

function assistantExpenseSummary(expense) {
  return {
    id: normalizeText(expense?.id),
    pointName: normalizeText(expense?.pointName || pointName(expense?.pointId)),
    expenseDate: normalizeText(expense?.expenseDate),
    expenseTypeLabel: normalizeText(expense?.expenseTypeLabel || expenseTypeLabel(expense?.expenseType)),
    amount: normalizeText(expense?.amount),
    paymentMethodLabel: normalizeText(expense?.paymentMethodLabel || expensePaymentMethodLabel(expense?.paymentMethod)),
    comment: assistantShortText(expense?.comment, 360),
    createdByName: normalizeText(expense?.createdByName),
    createdAt: normalizeText(expense?.createdAt),
    googleDriveStatus: normalizeText(expense?.googleDrive?.status),
  };
}

function assistantClaimSummary(claim) {
  return {
    id: normalizeText(claim?.id),
    date: normalizeText(claim?.date),
    amount: normalizeText(claim?.amount),
    pointName: normalizeText(claim?.pointName || pointName(claim?.pointId)),
    claimNumber: normalizeText(claim?.claimNumber),
    company: assistantShortText(claim?.company, 160),
    statusLabel: normalizeText(claim?.statusLabel || claimStatusLabel(claim?.status)),
    resolutionDate: normalizeText(claim?.resolutionDate),
    resolutionDateLabel: normalizeText(claim?.resolutionDateLabel || claimResolutionDateLabel(claim?.status)),
    guiltyEmployeeName: normalizeText(claim?.guiltyEmployeeName),
    comment: assistantShortText(claim?.comment, 360),
    updatedAt: normalizeText(claim?.updatedAt),
  };
}

function assistantScheduleSummary(schedule, user) {
  const rows = Array.isArray(schedule?.rows) ? sanitizeScheduleRowsForActor(schedule.rows, user) : [];
  return {
    pointId: normalizeText(schedule?.pointId),
    pointName: pointName(schedule?.pointId),
    month: normalizeText(schedule?.month),
    updatedAt: normalizeText(schedule?.updatedAt),
    rowCount: rows.length,
    rows: rows.slice(0, 24).map((row) => ({
      employeeName: normalizeText(row.employeeName),
      rowType: normalizeText(row.rowType),
      workedDays: assistantScheduleWorkedDays(row.days),
      dayNumbers: assistantScheduleDayNumbers(row.days),
    })),
  };
}

function assistantScheduleWorkedDays(days) {
  return assistantScheduleDayNumbers(days).length;
}

function assistantScheduleDayNumbers(days) {
  if (!days || typeof days !== 'object') return [];
  return Object.entries(days)
    .filter(([, value]) => value && typeof value === 'object')
    .filter(([, value]) => normalizeText(value.rateRub) || normalizeText(value.issuedCount) || normalizeText(value.runnerHours))
    .map(([day]) => Number(day))
    .filter((day) => Number.isInteger(day))
    .sort((left, right) => left - right);
}

function assistantShortText(value, maxLength = 300) {
  const text = normalizeText(value);
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function canEditSchedule(user) {
  return hasSectionAccess(user, 'schedule') && visibleSchedulePointsFor(user).length > 0;
}

function canManageAllSchedule(user) {
  return user.role === 'owner' || (user.role === 'admin' && canEditSchedule(user));
}

function canViewScheduleFinancials(user) {
  return user.role === 'owner' || user.role === 'admin';
}

function canManageRepairs(user) {
  return user.role === 'owner' || (['admin', 'installer'].includes(user.role) && hasSectionAccess(user, 'repairs'));
}

function canDeleteRepairs(user) {
  return user.role === 'owner' || (user.role === 'admin' && hasSectionAccess(user, 'repairs'));
}

function canCreateRepairs(user) {
  return hasSectionAccess(user, 'repairs') && visibleRepairPointsFor(user).length > 0;
}

function canViewRepairsByOtherAuthors(user) {
  return canManageRepairs(user) || user.role === 'installer';
}

function assertCanViewRepair(actor, repair) {
  if (!repair) throw new ApiError(404, 'Заявка на ремонт не найдена.');
  requireSectionAccess(actor, 'repairs');
  requireRepairPointAccess(actor, repair.pointId);
  if (canViewRepairsByOtherAuthors(actor) || repair.createdBy === actor.id) return;
  throw new ApiError(403, 'Недостаточно прав.');
}

function canManageExpenses(user) {
  return user.role === 'owner' || (user.role === 'admin' && hasSectionAccess(user, 'expenses'));
}

function canManageClaims(user) {
  return user.role === 'owner' || (user.role === 'admin' && hasSectionAccess(user, 'claims'));
}

function canViewClaimCompany(user) {
  return canManageClaims(user);
}

function canManageRetailPoints(user) {
  return user.role === 'owner' || (user.role === 'admin' && hasSectionAccess(user, 'points'));
}

function canManageCompanies(user) {
  return user.role === 'owner' || (user.role === 'admin' && hasSectionAccess(user, 'companies'));
}

function canManageReports(user) {
  return user.role === 'owner' || (user.role === 'admin' && hasSectionAccess(user, 'reports'));
}

function canViewConstants(user) {
  return user.role === 'owner';
}

function canManageConstants(user) {
  return user.role === 'owner';
}

function canManageTasks(user) {
  return user.role === 'owner' || (user.role === 'admin' && hasSectionAccess(user, 'tasks'));
}

function canCreateTasks(user) {
  return hasSectionAccess(user, 'tasks');
}

function assertCanViewTask(actor, task) {
  if (!task) throw new ApiError(404, 'Задача не найдена.');
  requireSectionAccess(actor, 'tasks');
  if (canManageTasks(actor) || task.createdBy === actor.id || task.assigneeId === actor.id) return;
  throw new ApiError(403, 'Недостаточно прав.');
}

function canViewRequests(user) {
  return Boolean(user?.id);
}

function canCreateRequests(user) {
  return canViewRequests(user) && visibleRequestPointsFor(user).length > 0;
}

function canManageRequests(user) {
  return user.role === 'owner' || user.role === 'admin';
}

function assertCanViewRequest(actor, request) {
  if (!request) throw new ApiError(404, 'Заявка не найдена.');
  if (!canViewRequests(actor)) {
    throw new ApiError(403, 'Недостаточно прав.');
  }
  if (canManageRequests(actor) || request.createdBy === actor.id) return;
  throw new ApiError(403, 'Недостаточно прав.');
}

function canViewDevelopment(user) {
  return user.role === 'owner' || user.role === 'admin' || hasSectionAccess(user, 'development');
}

function canCreateDevelopmentProposal(user) {
  return canViewDevelopment(user);
}

function canManageDevelopment(user) {
  return user.role === 'owner';
}

function canDeleteDevelopmentProposal(actor, proposal) {
  if (!proposal || !canViewDevelopment(actor)) return false;
  if (actor.role === 'owner') return true;
  return actor.role === 'admin' && proposal.createdBy === actor.id;
}

function assertCanDeleteDevelopmentProposal(actor, proposal) {
  if (!proposal) {
    throw new ApiError(404, 'Предложение не найдено.');
  }
  if (!canDeleteDevelopmentProposal(actor, proposal)) {
    throw new ApiError(403, 'Недостаточно прав для удаления предложения.');
  }
}

function assertCanViewDevelopmentProposal(actor, proposal) {
  if (!canViewDevelopment(actor)) {
    throw new ApiError(403, 'Недостаточно прав.');
  }
  if (!canManageDevelopment(actor) && proposal.createdBy !== actor.id) {
    throw new ApiError(403, 'Нет доступа к этому предложению.');
  }
}

function assertCanModifyDevelopmentAttachments(actor, proposal) {
  assertCanViewDevelopmentProposal(actor, proposal);
  if (canManageDevelopment(actor)) return;
  if (proposal.createdBy === actor.id && !['rejected', 'implemented'].includes(proposal.status)) return;
  throw new ApiError(403, 'Файлы этого предложения может менять только владелец.');
}

function canManageUsers(user) {
  return user.role === 'owner' || (user.role === 'admin' && hasSectionAccess(user, 'employees'));
}

function visibleSectionIds(user) {
  return effectiveAllowedSections(user);
}

function effectiveAllowedSections(user) {
  if (user.role === 'owner') return allSectionIds();
  const sections = new Set(normalizeAllowedSections(user.allowedSections || []));
  if (normalizeAllowedPoints(user.allowedPoints || []).length) {
    sections.add('schedule');
  }
  if (user.role === 'admin') {
    sections.add('employees');
    if (!user.printFormsAccessConfigured) sections.add('printForms');
    if (!user.surveillanceAccessConfigured) sections.add('surveillance');
  }
  return allSectionIds().filter((section) => sections.has(section));
}

function visiblePointsFor(user) {
  if (user.role === 'owner') return POINTS;
  const allowed = new Set(normalizeAllowedPoints(user.allowedPoints || []));
  return POINTS.filter((point) => allowed.has(point.id));
}

function visibleSchedulePointsFor(user) {
  if (user.role === 'owner' || user.role === 'admin') return POINTS;
  return visiblePointsFor(user);
}

function visibleRepairPointsFor(user) {
  if (user.role === 'owner' || user.role === 'admin') return POINTS;
  const points = visiblePointsFor(user);
  if (points.length || user.role === 'installer') return points;
  return hasSectionAccess(user, 'repairs') ? POINTS : [];
}

function visibleExpensePointsFor(user) {
  if (user.role === 'owner' || (user.role === 'admin' && hasSectionAccess(user, 'expenses'))) return POINTS;
  return visiblePointsFor(user);
}

function visibleRequestPointsFor(user) {
  return visiblePointsFor(user);
}

function visibleClaimPointsFor(user) {
  if (user.role === 'owner' || user.role === 'admin') return POINTS;
  return visiblePointsFor(user);
}

function hasSectionAccess(user, sectionId) {
  if (user.role === 'owner') return true;
  return visibleSectionIds(user).includes(sectionId);
}

function hasPointAccess(user, pointId) {
  if (user.role === 'owner') return true;
  return visiblePointsFor(user).some((point) => point.id === pointId);
}

function hasSchedulePointAccess(user, pointId) {
  if (user.role === 'owner' || user.role === 'admin') return true;
  return hasPointAccess(user, pointId);
}

function hasRepairPointAccess(user, pointId) {
  return visibleRepairPointsFor(user).some((point) => point.id === pointId);
}

function hasClaimPointAccess(user, pointId) {
  return visibleClaimPointsFor(user).some((point) => point.id === pointId);
}

function hasExpensePointAccess(user, pointId) {
  return visibleExpensePointsFor(user).some((point) => point.id === pointId);
}

function hasRequestPointAccess(user, pointId) {
  return visibleRequestPointsFor(user).some((point) => point.id === pointId);
}

function requireSectionAccess(user, sectionId) {
  if (!hasSectionAccess(user, sectionId)) {
    throw new ApiError(403, 'Нет доступа к этому разделу.');
  }
}

function requirePointAccess(user, pointId) {
  if (!hasPointAccess(user, pointId)) {
    throw new ApiError(403, 'Нет доступа к этой торговой точке.');
  }
}

function requireSchedulePointAccess(user, pointId) {
  if (!hasSchedulePointAccess(user, pointId)) {
    requirePointAccess(user, pointId);
  }
}

function requireRepairPointAccess(user, pointId) {
  if (!hasRepairPointAccess(user, pointId)) {
    requirePointAccess(user, pointId);
  }
}

function requireClaimPointAccess(user, pointId) {
  if (!hasClaimPointAccess(user, pointId)) {
    requirePointAccess(user, pointId);
  }
}

function requireExpensePointAccess(user, pointId) {
  if (!hasExpensePointAccess(user, pointId)) {
    throw new ApiError(403, 'Нет доступа к этой торговой точке.');
  }
}

function requireRequestPointAccess(user, pointId) {
  if (!hasRequestPointAccess(user, pointId)) {
    throw new ApiError(403, 'Нет доступа к этой торговой точке.');
  }
}

function assertCanGrantAccess(actor, employee, existingUser = null) {
  if (actor.role === 'owner') return;
  const actorSections = new Set(visibleSectionIds(actor));
  const actorPoints = new Set(visiblePointsFor(actor).map((point) => point.id));
  const existingSections = new Set(normalizeAllowedSections(existingUser?.allowedSections || []));
  const existingPoints = new Set(normalizeAllowedPoints(existingUser?.allowedPoints || []));
  const extraSections = employee.allowedSections.filter((section) => (
    !actorSections.has(section) && !existingSections.has(section)
  ));
  const extraPoints = employee.allowedPoints.filter((pointId) => (
    !actorPoints.has(pointId) && !existingPoints.has(pointId)
  ));

  if (extraSections.length || extraPoints.length) {
    throw new ApiError(403, 'Нельзя выдать доступ шире собственного.');
  }
}

function scopeEmployeeAccessForActor(actor, employee, existingUser = null) {
  if (actor.role === 'owner') return employee;
  const role = existingUser ? existingUser.role : 'employee';
  const actorPointIds = new Set(visiblePointsFor(actor).map((point) => point.id));
  const requestedPoints = normalizeAllowedPoints(employee.allowedPoints || []);
  const existingPoints = normalizeAllowedPoints(existingUser?.allowedPoints || []);
  const preservedPoints = existingPoints.filter((pointId) => !actorPointIds.has(pointId));
  const editablePoints = requestedPoints.filter((pointId) => actorPointIds.has(pointId));
  return {
    ...employee,
    role,
    allowedSections: existingUser
      ? normalizeAllowedSections(existingUser.allowedSections || [])
      : [],
    allowedReports: existingUser
      ? effectiveAllowedReports(existingUser)
      : [],
    allowedPoints: existingUser
      ? [...new Set([...preservedPoints, ...editablePoints])]
      : editablePoints,
  };
}

function assertCanAssignCompanyPoints(actor, pointIds) {
  if (actor.role === 'owner') return;
  const actorPoints = new Set(visiblePointsFor(actor).map((point) => point.id));
  const extraPoints = normalizeAllowedPoints(pointIds || []).filter((pointId) => !actorPoints.has(pointId));
  if (extraPoints.length) {
    throw new ApiError(403, 'Нельзя привязать компанию к торговой точке без собственного доступа.');
  }
}

function visibleCompaniesForActor(actor, companies) {
  if (actor.role === 'owner') return companies;
  const allowedPointIds = new Set(visiblePointsFor(actor).map((point) => point.id));
  return companies.filter((company) => {
    const pointIds = normalizeAllowedPoints(company.pointIds || []);
    return !pointIds.length || pointIds.some((pointId) => allowedPointIds.has(pointId));
  });
}

function assertCanViewCompany(actor, company) {
  if (visibleCompaniesForActor(actor, [company]).length) return;
  throw new ApiError(403, 'Нет доступа к этой компании.');
}

function sessionCookie(sid) {
  return [
    `session=${encodeURIComponent(sid)}`,
    'Path=/',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'HttpOnly',
    'SameSite=Lax',
  ].join('; ');
}

function clearSessionCookie() {
  return 'session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax';
}

function parseCookies(header) {
  const cookies = {};
  for (const part of header.split(';')) {
    const [rawKey, ...rawValue] = part.trim().split('=');
    if (!rawKey) continue;
    cookies[rawKey] = decodeURIComponent(rawValue.join('=') || '');
  }
  return cookies;
}

function validateRegistration(input, options = {}) {
  const errors = [];
  const hasSeparateName = options.requireSeparateName
    || (!normalizeText(input.fullName) && ['lastName', 'firstName', 'middleName'].some((field) => normalizeText(input[field])));
  let nameParts = { fullName: normalizeText(input.fullName), lastName: '', firstName: '', middleName: '' };
  let phone = '';
  const email = normalizeEmail(input.email);

  try {
    nameParts = normalizeNameParts(input, { requireSeparate: hasSeparateName });
  } catch (error) {
    errors.push(...(Array.isArray(error.details) ? error.details : [error.message]));
  }

  try {
    phone = normalizeRussianPhone(input.phone);
  } catch {
    errors.push('Укажите телефон в формате +7 (xxx) xxx-xx-xx.');
  }

  if (!email) {
    errors.push('Email обязателен.');
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 180) {
    errors.push('Укажите корректный email.');
  }

  if (errors.length) {
    throw new ApiError(400, 'Проверьте заполнение полей.', errors);
  }

  return { ...nameParts, phone, email };
}

function validateEmployeeRecord(input, options = {}) {
  const base = validateRegistration(input);
  const employmentDetails = printForms.normalizeEmploymentDetails(input.employmentDetails);
  const position = normalizeText(input.position);
  const role = options.allowOwner && input.role === 'owner'
    ? 'owner'
    : normalizeAccountRole(input.role || 'employee');
  const officialSalary = normalizeOptionalNumber(input.officialSalary, 'Оф. оклад');
  const unofficialSalary = normalizeUnofficialSalaryForRole(input.unofficialSalary, role);
  const hireDate = normalizeDateInput(input.hireDate);
  const officialEmployment = parseBoolean(input.officialEmployment);
  const hasPremiumHistory = Object.prototype.hasOwnProperty.call(input, 'premiumHistory');
  const premiumHistory = hasPremiumHistory
    ? normalizePremiumHistory(input.premiumHistory, { strict: true })
    : null;
  const premium = hasPremiumHistory
    ? premiumFieldsFromHistory(premiumHistory)
    : normalizePremiumFields(input);
  const allowedSections = role === 'owner'
    ? allSectionIds()
    : normalizeAllowedSections(input.allowedSections || []);
  const allowedPoints = normalizeAllowedPointsForRole(role, input.allowedPoints || []);
  const allowedReports = normalizeAllowedReportsForRole(role, allowedSections, input.allowedReports || []);

  if (position.length > 120) {
    throw new ApiError(400, 'Должность слишком длинная.');
  }

  return {
    ...base,
    employmentDetails,
    position,
    officialSalary,
    unofficialSalary,
    hireDate,
    officialEmployment,
    premiumEnabled: premium.premiumEnabled,
    premiumAmount: premium.premiumAmount,
    premiumStartDate: premium.premiumStartDate,
    premiumHistory: hasPremiumHistory ? premiumHistory : premiumHistoryFromFields(premium),
    premiumHistoryMode: hasPremiumHistory ? 'replace' : 'merge',
    role,
    allowedSections,
    allowedPoints,
    allowedReports,
  };
}

function roleRequiresUnofficialSalary(role) {
  return ['owner', 'admin', 'installer'].includes(role);
}

function isEmployeeLikeRole(role) {
  return role === 'employee' || role === 'runner';
}

function normalizeUnofficialSalaryForRole(value, role) {
  if (isEmployeeLikeRole(role)) return '';
  const salary = normalizeOptionalNumber(value, 'Неоф. оклад');
  if (roleRequiresUnofficialSalary(role) && !salary) {
    throw new ApiError(400, 'Неоф. оклад обязателен для этого типа учетной записи.');
  }
  return salary;
}

function normalizeNameParts(input, options = {}) {
  const lastName = normalizeText(input.lastName);
  const firstName = normalizeText(input.firstName);
  const middleName = normalizeText(input.middleName);
  const fullName = normalizeText(input.fullName);
  const errors = [];

  if (options.requireSeparate) {
    if (!lastName) errors.push('Фамилия обязательна.');
    if (!firstName) errors.push('Имя обязательно.');
    if (!middleName) errors.push('Отчество обязательно.');
    for (const [label, value] of [
      ['Фамилия', lastName],
      ['Имя', firstName],
      ['Отчество', middleName],
    ]) {
      if (value.length > 60) errors.push(`${label} слишком длинное.`);
    }
    const combinedName = [lastName, firstName, middleName].filter(Boolean).join(' ');
    if (combinedName.length > 120) errors.push('ФИО слишком длинное.');
    if (errors.length) throw new ApiError(400, 'Проверьте заполнение ФИО.', errors);
    return {
      fullName: combinedName,
      lastName,
      firstName,
      middleName,
    };
  }

  if (!fullName) {
    errors.push('ФИО обязательно.');
  } else if (fullName.length < 5 || fullName.split(/\s+/).length < 2) {
    errors.push('Укажите ФИО минимум из двух слов.');
  } else if (fullName.length > 120) {
    errors.push('ФИО слишком длинное.');
  }
  if (errors.length) throw new ApiError(400, 'Проверьте заполнение ФИО.', errors);
  const parts = fullName.split(/\s+/);
  return {
    fullName,
    lastName: lastName || parts[0] || '',
    firstName: firstName || parts[1] || '',
    middleName: middleName || parts.slice(2).join(' '),
  };
}

function normalizeRussianPhone(value) {
  const raw = normalizeText(value);
  if (!raw) throw new ApiError(400, 'Номер телефона обязателен.');
  const digits = raw.replace(/\D/g, '');
  let national = digits;
  if (digits.length === 11 && (digits.startsWith('7') || digits.startsWith('8'))) {
    national = digits.slice(1);
  }
  if (national.length !== 10) {
    throw new ApiError(400, 'Укажите телефон в формате +7 (xxx) xxx-xx-xx.');
  }
  return `+7 (${national.slice(0, 3)}) ${national.slice(3, 6)}-${national.slice(6, 8)}-${national.slice(8)}`;
}

function safeNormalizeRussianPhone(value) {
  try {
    return normalizeRussianPhone(value);
  } catch {
    return '';
  }
}

function normalizeAccountRole(role) {
  if (['employee', 'admin', 'installer', 'partner', 'runner'].includes(role)) return role;
  throw new ApiError(400, 'Неизвестный тип учетной записи.');
}

function normalizePremiumFields(input) {
  const premiumEnabled = parseBoolean(input.premiumEnabled);
  const premiumStartDate = normalizeDateInput(input.premiumStartDate);
  const premiumAmount = premiumEnabled
    ? normalizeOptionalNumber(input.premiumAmount, 'Премия')
    : '';

  if (premiumEnabled && !premiumAmount) {
    throw new ApiError(400, 'Укажите размер премии.');
  }
  if (premiumEnabled && !premiumStartDate) {
    throw new ApiError(400, 'Укажите дату начала действия премии.');
  }

  return { premiumEnabled, premiumAmount, premiumStartDate };
}

function premiumHistoryFromFields(premium) {
  if (!premium.premiumStartDate) return [];
  return [{
    active: Boolean(premium.premiumEnabled && premium.premiumAmount),
    amount: premium.premiumEnabled ? premium.premiumAmount : '',
    startDate: premium.premiumStartDate,
  }];
}

function normalizePremiumHistory(history, options = {}) {
  if (!Array.isArray(history)) return [];
  const strict = Boolean(options.strict);
  const byDate = new Map();
  for (const item of history) {
    const startDate = normalizeDateInput(item?.startDate);
    if (!startDate) {
      if (strict && (parseBoolean(item?.active) || normalizeText(item?.amount))) {
        throw new ApiError(400, 'Укажите дату начала премии.');
      }
      continue;
    }
    const active = parseBoolean(item.active);
    const amount = active ? normalizeOptionalNumber(item.amount, 'Премия') : '';
    if (active && !amount) {
      if (strict) throw new ApiError(400, 'Укажите размер премии.');
      continue;
    }
    byDate.set(startDate, { active, amount, startDate });
  }
  return Array.from(byDate.values()).sort((left, right) => left.startDate.localeCompare(right.startDate));
}

function premiumFieldsFromHistory(history) {
  const latest = normalizePremiumHistory(history).at(-1);
  if (!latest) {
    return { premiumEnabled: false, premiumAmount: '', premiumStartDate: '' };
  }
  return {
    premiumEnabled: Boolean(latest.active && latest.amount),
    premiumAmount: latest.active ? latest.amount : '',
    premiumStartDate: latest.startDate,
  };
}

function premiumHistoryForUser(user) {
  const history = normalizePremiumHistory(user?.premiumHistory);
  if (!history.length && user?.premiumStartDate) {
    history.push(...premiumHistoryFromFields({
      premiumEnabled: parseBoolean(user.premiumEnabled),
      premiumAmount: user.premiumAmount || '',
      premiumStartDate: user.premiumStartDate || '',
    }));
  }
  return history.sort((left, right) => left.startDate.localeCompare(right.startDate));
}

function mergePremiumHistory(history, premium) {
  const normalized = normalizePremiumHistory(history);
  if (!premium.premiumStartDate) return normalized;

  const next = {
    active: Boolean(premium.premiumEnabled && premium.premiumAmount),
    amount: premium.premiumEnabled ? premium.premiumAmount : '',
    startDate: premium.premiumStartDate,
  };
  const byDate = new Map(normalized.map((item) => [item.startDate, item]));
  byDate.set(next.startDate, next);
  return Array.from(byDate.values()).sort((left, right) => left.startDate.localeCompare(right.startDate));
}

function premiumForMonth(user, month) {
  if (!user) return inactivePremium();
  const history = premiumHistoryForUser(user);

  const monthEnd = new Date(`${month}-${String(getDaysInMonth(month)).padStart(2, '0')}T23:59:59Z`);
  const effective = history
    .filter((item) => new Date(`${item.startDate}T00:00:00Z`).getTime() <= monthEnd.getTime())
    .pop();

  if (!effective || !effective.active || !effective.amount) return inactivePremium();
  return {
    active: true,
    amount: effective.amount,
    startDate: effective.startDate,
  };
}

function inactivePremium() {
  return { active: false, amount: '', startDate: '' };
}

function reportDirectory() {
  return REPORT_DIRECTORY.map((report) => ({ ...report }));
}

function assignableReportDirectory() {
  return reportDirectory();
}

function reportDirectoryForUser(user) {
  const allowed = new Set(effectiveAllowedReports(user));
  return reportDirectory().filter((report) => allowed.has(report.id) && reportAllowedForUser(user, report.id));
}

function allReportIds() {
  return REPORT_DIRECTORY.map((report) => report.id);
}

function normalizeAllowedReports(value) {
  const valid = new Set(allReportIds());
  return arrayFromInput(value).filter((item, index, array) => {
    return valid.has(item) && array.indexOf(item) === index;
  });
}

function defaultReportIdsForRole(role) {
  if (role === 'admin' || role === 'partner') return ['expense-report'];
  return [];
}

function mergeReportIds(...lists) {
  return normalizeAllowedReports(lists.flatMap((list) => arrayFromInput(list)));
}

function normalizeAllowedReportsForRole(role, allowedSections, value) {
  if (role === 'owner') return allReportIds();
  if (!normalizeAllowedSections(allowedSections || []).includes('reports')) return [];
  if (value === null || value === undefined) return mergeReportIds(defaultReportIdsForRole(role));
  return allowedReportIdsForRole(role, normalizeAllowedReports(value || []));
}

function effectiveAllowedReports(user) {
  if (user.role === 'owner') return allReportIds();
  if (!hasSectionAccess(user, 'reports')) return [];
  if (Array.isArray(user.allowedReports)) {
    const reports = allowedReportIdsForRole(user.role, normalizeAllowedReports(user.allowedReports));
    if ((Number(user.reportAccessDefaultsVersion) || 0) < REPORT_ACCESS_DEFAULTS_VERSION) {
      return allowedReportIdsForRole(user.role, mergeReportIds(reports, defaultReportIdsForRole(user.role)));
    }
    return reports;
  }
  // Legacy section-wide access must not implicitly grant a newly available restricted report.
  return allowedReportIdsForRole(user.role, REPORT_DIRECTORY.filter((report) => !report.allowedRoles).map((report) => report.id));
}

function hasReportAccess(user, reportId) {
  return hasSectionAccess(user, 'reports')
    && reportAllowedForUser(user, reportId)
    && effectiveAllowedReports(user).includes(reportId);
}

function reportAllowedForUser(user, reportId) {
  const report = REPORT_DIRECTORY.find((entry) => entry.id === reportId);
  return Boolean(report && (!report.allowedRoles || report.allowedRoles.includes(user?.role)));
}

function allowedReportIdsForRole(role, reportIds) {
  const ids = normalizeAllowedReports(reportIds || []);
  if (role === 'owner') return ids;
  return ids.filter((reportId) => reportAllowedForUser({ role }, reportId));
}

function requireReportAccess(user, reportId) {
  requireSectionAccess(user, 'reports');
  if (!hasReportAccess(user, reportId)) {
    throw new ApiError(403, 'Нет доступа к этому отчету.');
  }
}

function normalizeReportMonth(value) {
  const month = normalizeText(value);
  if (!/^\d{4}-\d{2}$/.test(month)) {
    throw new ApiError(400, 'Укажите месяц отчета в формате ГГГГ-ММ.');
  }
  getDaysInMonth(month);
  return month;
}

function normalizeReports(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const adminPayroll = source.adminPayroll && typeof source.adminPayroll === 'object' && !Array.isArray(source.adminPayroll)
    ? source.adminPayroll
    : {};
  const managementReport = source.managementReport && typeof source.managementReport === 'object' && !Array.isArray(source.managementReport)
    ? source.managementReport
    : {};
  const normalizedAdminPayroll = {};
  const normalizedManagementReport = {};

  for (const [month, report] of Object.entries(adminPayroll)) {
    try {
      const normalizedMonth = normalizeReportMonth(month);
      normalizedAdminPayroll[normalizedMonth] = {
        updatedAt: normalizeText(report?.updatedAt),
        rows: normalizeAdminPayrollSavedRows(report?.rows || {}),
      };
    } catch {
      // Ignore malformed historical report buckets instead of blocking all reports.
    }
  }

  for (const [month, report] of Object.entries(managementReport)) {
    try {
      const normalizedMonth = normalizeReportMonth(month);
      normalizedManagementReport[normalizedMonth] = {
        updatedAt: normalizeText(report?.updatedAt),
        rows: normalizeManagementReportSavedRows(report?.rows || {}),
      };
    } catch {
      // Ignore malformed historical report buckets instead of blocking all reports.
    }
  }

  return {
    adminPayroll: normalizedAdminPayroll,
    managementReport: normalizedManagementReport,
  };
}

function normalizeAdminPayrollSavedRows(rows) {
  const normalized = {};

  if (Array.isArray(rows)) {
    for (const row of rows) {
      const employeeId = normalizeText(row?.employeeId);
      if (!employeeId) continue;
      normalized[employeeId] = normalizeAdminPayrollManualRow({ ...row, employeeId });
    }
    return normalized;
  }

  if (rows && typeof rows === 'object') {
    for (const [employeeId, row] of Object.entries(rows)) {
      const id = normalizeText(row?.employeeId || employeeId);
      if (!id) continue;
      normalized[id] = normalizeAdminPayrollManualRow({ ...row, employeeId: id });
    }
  }

  return normalized;
}

function normalizeAdminPayrollManualRows(rows) {
  if (!Array.isArray(rows)) {
    throw new ApiError(400, 'Строки отчета должны быть массивом.');
  }

  const normalized = {};
  for (const row of rows) {
    const employeeId = normalizeText(row?.employeeId);
    if (!employeeId) continue;
    normalized[employeeId] = normalizeAdminPayrollManualRow(row);
  }
  return normalized;
}

function normalizeAdminPayrollManualRowsForSave(rows, claimFines = new Map()) {
  const normalized = normalizeAdminPayrollManualRows(rows);
  for (const [employeeId, row] of Object.entries(normalized)) {
    const automaticFines = claimFines.get(employeeId) || 0;
    if (!automaticFines) continue;
    const submittedFines = reportMoneyNumber(row.fines);
    const manualFines = Math.max(0, submittedFines - automaticFines);
    row.fines = manualFines ? reportMoneyString(manualFines) : '';
  }
  return normalized;
}

function normalizeAdminPayrollManualRow(row) {
  return {
    employeeId: normalizeText(row?.employeeId),
    advanceCard: normalizeOptionalNumber(row?.advanceCard, 'Аванс на карту'),
    salaryCard: normalizeOptionalNumber(row?.salaryCard, 'ЗП на карту'),
    advanceExtra: normalizeOptionalNumber(row?.advanceExtra, 'Аванс экстра'),
    fines: normalizeOptionalNumber(row?.fines, 'Штрафы'),
    comment: normalizeLimitedText(row?.comment, 500, 'Комментарий'),
  };
}

function normalizeManagementReportSavedRows(rows) {
  const normalized = {};

  if (Array.isArray(rows)) {
    for (const row of rows) {
      const pointId = normalizeText(row?.pointId);
      if (!pointId) continue;
      normalized[pointId] = normalizeManagementReportManualRow({ ...row, pointId });
    }
    return normalized;
  }

  if (rows && typeof rows === 'object') {
    for (const [pointId, row] of Object.entries(rows)) {
      const id = normalizeText(row?.pointId || pointId);
      if (!id) continue;
      normalized[id] = normalizeManagementReportManualRow({ ...row, pointId: id });
    }
  }

  return normalized;
}

function normalizeManagementReportManualRows(rows) {
  if (!Array.isArray(rows)) {
    throw new ApiError(400, 'Строки управленческого отчета должны быть массивом.');
  }

  const normalized = {};
  for (const row of rows) {
    const pointId = normalizeText(row?.pointId);
    if (!pointId) continue;
    normalized[pointId] = normalizeManagementReportManualRow(row);
  }
  return normalized;
}

function normalizeManagementReportManualRowsForSave(rows, previousRows = {}, actor = {}, now = new Date().toISOString()) {
  if (!Array.isArray(rows)) {
    throw new ApiError(400, 'Строки управленческого отчета должны быть массивом.');
  }

  const previous = normalizeManagementReportSavedRows(previousRows || {});
  const normalized = {};
  for (const row of rows) {
    const pointId = normalizeText(row?.pointId);
    if (!pointId) continue;
    const normalizedRow = normalizeManagementReportManualRow(row);
    const hasSubmittedNotes = row && Object.prototype.hasOwnProperty.call(row, 'notes');
    normalizedRow.notes = hasSubmittedNotes
      ? mergeManagementReportCellNotesForSave(row.notes, previous[pointId]?.notes || {}, actor, now)
      : previous[pointId]?.notes || {};
    normalized[pointId] = normalizedRow;
  }
  return normalized;
}

function normalizeManagementReportManualRow(row) {
  return {
    pointId: normalizeText(row?.pointId),
    utilities: normalizeOptionalNumber(row?.utilities, 'Коммуналка'),
    accountingPayrollTaxesOther: normalizeOptionalNumber(row?.accountingPayrollTaxesOther, 'Бух, зп налоги, др.'),
    requirementsOffset: normalizeOptionalNumber(row?.requirementsOffset, 'Зачет требований'),
    revenue: normalizeOptionalNumber(row?.revenue, 'Выручка', 1_000_000_000_000),
    reward: normalizeOptionalNumber(row?.reward, 'Вознаграждение'),
    additionalIncome: normalizeOptionalNumber(row?.additionalIncome, 'Доп.доход'),
    notes: normalizeManagementReportCellNotes(row?.notes),
  };
}

function normalizeManagementReportCellNotes(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const normalized = {};
  for (const [field, note] of Object.entries(source)) {
    const key = normalizeText(field);
    if (!MANAGEMENT_REPORT_CELL_FIELD_SET.has(key)) continue;
    const normalizedNote = normalizeManagementReportCellNote(note);
    if (normalizedNote.text) {
      normalized[key] = normalizedNote;
    }
  }
  return normalized;
}

function normalizeManagementReportCellNote(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  const text = normalizeLimitedText(source ? source.text : value, 1000, 'Примечание');
  if (!text) {
    return {
      text: '',
      createdBy: '',
      createdByName: '',
      createdAt: '',
      updatedBy: '',
      updatedByName: '',
      updatedAt: '',
    };
  }
  return {
    text,
    createdBy: normalizeLimitedText(source?.createdBy, 120, 'Автор примечания'),
    createdByName: normalizeLimitedText(source?.createdByName, 160, 'Автор примечания'),
    createdAt: normalizeLimitedText(source?.createdAt, 40, 'Дата примечания'),
    updatedBy: normalizeLimitedText(source?.updatedBy, 120, 'Автор изменения примечания'),
    updatedByName: normalizeLimitedText(source?.updatedByName, 160, 'Автор изменения примечания'),
    updatedAt: normalizeLimitedText(source?.updatedAt, 40, 'Дата изменения примечания'),
  };
}

function mergeManagementReportCellNotesForSave(submittedNotes, previousNotes, actor, now) {
  const submitted = normalizeManagementReportCellNotes(submittedNotes);
  const previous = normalizeManagementReportCellNotes(previousNotes);
  const actorId = normalizeText(actor?.id);
  const actorName = normalizeText(actor?.fullName || actor?.email || actorId);
  const timestamp = normalizeText(now) || new Date().toISOString();
  const merged = {};

  for (const [field, note] of Object.entries(submitted)) {
    const previousNote = previous[field];
    if (previousNote && previousNote.text === note.text) {
      merged[field] = {
        ...note,
        createdBy: previousNote.createdBy || note.createdBy || actorId,
        createdByName: previousNote.createdByName || note.createdByName || actorName,
        createdAt: previousNote.createdAt || note.createdAt || timestamp,
        updatedBy: previousNote.updatedBy || note.updatedBy || '',
        updatedByName: previousNote.updatedByName || note.updatedByName || '',
        updatedAt: previousNote.updatedAt || note.updatedAt || '',
      };
      continue;
    }

    merged[field] = {
      ...note,
      createdBy: previousNote?.createdBy || actorId,
      createdByName: previousNote?.createdByName || actorName,
      createdAt: previousNote?.createdAt || timestamp,
      updatedBy: previousNote ? actorId : '',
      updatedByName: previousNote ? actorName : '',
      updatedAt: previousNote ? timestamp : '',
    };
  }

  return merged;
}

function normalizeConstants(value) {
  const source = Array.isArray(value) ? value : [];
  const byId = new Map(DEFAULT_CONSTANTS.map((constant) => [constant.id, normalizeConstant(constant)]));

  for (const constant of source) {
    const normalized = normalizeConstant(constant);
    if (!normalized.id) continue;
    const base = byId.get(normalized.id);
    if (!base) {
      byId.set(normalized.id, normalized);
      continue;
    }
    byId.set(normalized.id, {
      ...base,
      ...normalized,
      name: normalized.name || base.name,
      entries: mergeConstantEntries(base.entries, normalized.entries),
      createdAt: normalized.createdAt || base.createdAt,
      updatedAt: normalized.updatedAt || base.updatedAt,
      updatedBy: normalized.updatedBy || base.updatedBy,
    });
  }

  return [...byId.values()].sort((left, right) => left.name.localeCompare(right.name, 'ru'));
}

function normalizeConstant(constant) {
  return {
    id: normalizeText(constant?.id),
    name: normalizeText(constant?.name),
    entries: normalizeConstantEntries(constant?.entries || constant?.history || []),
    createdAt: normalizeText(constant?.createdAt),
    updatedAt: normalizeText(constant?.updatedAt),
    updatedBy: normalizeText(constant?.updatedBy),
  };
}

function mergeConstantEntries(...lists) {
  const byDate = new Map();
  for (const entry of lists.flat()) {
    if (!entry.effectiveDate) continue;
    byDate.set(entry.effectiveDate, entry);
  }
  return [...byDate.values()].sort((left, right) => right.effectiveDate.localeCompare(left.effectiveDate));
}

function normalizeConstantEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return mergeConstantEntries(entries.map(normalizeConstantEntry).filter(Boolean));
}

function normalizeConstantEntry(entry) {
  try {
    const effectiveDate = normalizeConstantDate(entry?.effectiveDate);
    const value = normalizeRequiredNumber(entry?.value, 'Значение константы');
    return {
      id: normalizeText(entry?.id) || crypto.randomUUID(),
      value,
      effectiveDate,
      createdAt: normalizeText(entry?.createdAt),
      createdBy: normalizeText(entry?.createdBy),
    };
  } catch {
    return null;
  }
}

function upsertConstantEntry(constants, constantId, input, actor) {
  const id = normalizeText(constantId);
  const normalized = normalizeConstants(constants);
  const target = normalized.find((constant) => constant.id === id);
  if (!target) throw new ApiError(404, 'Константа не найдена.');

  const effectiveDate = normalizeConstantDate(input?.effectiveDate);
  const entry = {
    id: crypto.randomUUID(),
    value: normalizeRequiredNumber(input?.value, 'Значение константы'),
    effectiveDate,
    createdAt: new Date().toISOString(),
    createdBy: actor.id,
  };
  target.entries = mergeConstantEntries(
    target.entries.filter((item) => item.effectiveDate !== effectiveDate),
    [entry],
  );
  target.updatedAt = new Date().toISOString();
  target.updatedBy = actor.id;
  return normalized;
}

function effectiveConstantValueForMonth(constants, constantId, month) {
  const periodEnd = reportMonthEndDate(month);
  const constant = normalizeConstants(constants).find((item) => item.id === constantId);
  if (!constant) return '0';
  const entry = constant.entries.find((item) => item.effectiveDate <= periodEnd);
  return entry?.value || '0';
}

function reportMonthEndDate(month) {
  const normalizedMonth = normalizeReportMonth(month);
  const [year, monthIndex] = normalizedMonth.split('-').map(Number);
  return new Date(Date.UTC(year, monthIndex, 0)).toISOString().slice(0, 10);
}

function normalizeConstantDate(value) {
  const date = normalizeText(value);
  if (!date) throw new ApiError(400, 'Укажите дату применения константы.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new ApiError(400, 'Дата применения константы должна быть в формате ГГГГ-ММ-ДД.');
  }
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new ApiError(400, 'Укажите корректную дату применения константы.');
  }
  return date;
}

function normalizeRequiredNumber(value, label) {
  const normalized = normalizeOptionalNumber(value, label);
  if (!normalized) throw new ApiError(400, `${label} должно быть заполнено.`);
  return normalized;
}

function reportPointScopeFor(actor) {
  // Other roles retain report-wide access; an empty partner scope grants no data.
  return actor?.role === 'partner' ? new Set(normalizeAllowedPoints(actor.allowedPoints || [])) : null;
}

function buildAdminPayrollReport(users, reports, month, claims = [], actor = null) {
  const pointScope = reportPointScopeFor(actor);
  const normalizedReports = normalizeReports(reports);
  const saved = normalizedReports.adminPayroll[month] || { rows: {}, updatedAt: '' };
  const manualRows = normalizeAdminPayrollSavedRows(saved.rows || {});
  const claimFines = adminClaimFinesForMonth(users, claims, month);
  const rows = users
    .filter((user) => user.role === 'admin')
    .filter((user) => {
      if (!pointScope) return true;
      const pointIds = normalizeAllowedPoints(user.allowedPoints || []);
      // An administrator's salary is indivisible, so partial point access is insufficient.
      return pointIds.length > 0 && pointIds.every((pointId) => pointScope.has(pointId));
    })
    .sort((left, right) => String(left.fullName || '').localeCompare(String(right.fullName || ''), 'ru'))
    .map((user) => {
      const manual = manualRows[user.id] || {};
      const pointsCount = normalizeAllowedPoints(user.allowedPoints || []).length;
      const bonusPoints = pointsCount * 3000;
      const unofficialSalary = reportMoneyNumber(user.unofficialSalary);
      const premium = premiumForMonth(user, month);
      const premiumAmount = premium.active ? reportMoneyNumber(premium.amount) : 0;
      const advanceCard = reportMoneyNumber(manual.advanceCard);
      const salaryCard = reportMoneyNumber(manual.salaryCard);
      const advanceExtra = reportMoneyNumber(manual.advanceExtra);
      const fines = reportMoneyNumber(manual.fines) + (claimFines.get(user.id) || 0);
      const payable = unofficialSalary + premiumAmount + bonusPoints
        - advanceCard - salaryCard - fines - advanceExtra;

      return {
        employeeId: user.id,
        fullName: user.fullName || '',
        pointsCount,
        bonusPoints: reportMoneyString(bonusPoints),
        unofficialSalary: reportMoneyString(unofficialSalary),
        premium: reportMoneyString(premiumAmount),
        advanceCard: manual.advanceCard || '',
        salaryCard: manual.salaryCard || '',
        advanceExtra: manual.advanceExtra || '',
        fines: fines ? reportMoneyString(fines) : '',
        payable: reportMoneyString(payable),
        comment: manual.comment || '',
      };
    });

  return {
    id: 'admin-payroll',
    title: 'Расчет ЗП админов',
    month,
    rows,
    updatedAt: saved.updatedAt || '',
  };
}

function adminClaimFinesForMonth(users, claims, month) {
  const usersById = new Map(users.map((user) => [user.id, user]));
  const fines = new Map();
  for (const claim of normalizeClaims(claims)) {
    if (claim.status !== 'withheld') continue;
    if (claimPayrollDate(claim).slice(0, 7) !== month) continue;
    const employee = usersById.get(claim.guiltyEmployeeId);
    if (!employee || employee.role !== 'admin') continue;
    fines.set(employee.id, (fines.get(employee.id) || 0) + toNumber(claim.amount));
  }
  return fines;
}

function buildExpenseReport(users, expenses, month, actor = null) {
  const pointScope = reportPointScopeFor(actor);
  const normalizedMonth = normalizeReportMonth(month);
  const reportExpenses = (Array.isArray(expenses) ? expenses : [])
    .filter((expense) => !pointScope || pointScope.has(expense.pointId))
    .map((expense) => hydrateExpense(expense, users))
    .filter((expense) => expenseReportMonth(expense) === normalizedMonth)
    .sort((left, right) => expenseSortTime(right) - expenseSortTime(left));
  const points = summarizeExpenseReportPoints(reportExpenses);

  return {
    id: 'expense-report',
    title: 'Хозрасходы',
    month: normalizedMonth,
    points,
    totals: calculateExpenseReportTotals(points),
    expenses: reportExpenses,
    authorOptions: expenseReportAuthorOptions(reportExpenses),
    generatedAt: new Date().toISOString(),
  };
}

function expenseReportMonth(expense) {
  const date = normalizeText(expense?.expenseDate || expense?.createdAt?.slice(0, 10));
  return /^\d{4}-\d{2}/.test(date) ? date.slice(0, 7) : '';
}

function summarizeExpenseReportPoints(expenses) {
  const byPoint = new Map();

  for (const expense of expenses) {
    const pointId = expense.pointId || '';
    if (!pointId) continue;
    if (!byPoint.has(pointId)) {
      byPoint.set(pointId, {
        pointId,
        pointName: expense.pointName || pointName(pointId),
        cashTotal: 0,
        cardTotal: 0,
        total: 0,
        count: 0,
      });
    }

    const row = byPoint.get(pointId);
    const amount = reportMoneyNumber(expense.amount);
    if (expense.paymentMethod === 'cash') {
      row.cashTotal += amount;
    } else if (expense.paymentMethod === 'corp_card' || expense.paymentMethod === 'card') {
      row.cardTotal += amount;
    }
    row.total += amount;
    row.count += 1;
  }

  return [...byPoint.values()]
    .sort((left, right) => left.pointName.localeCompare(right.pointName, 'ru'))
    .map((row) => ({
      ...row,
      cashTotal: reportMoneyString(row.cashTotal),
      cardTotal: reportMoneyString(row.cardTotal),
      total: reportMoneyString(row.total),
    }));
}

function calculateExpenseReportTotals(points) {
  const totals = { cashTotal: 0, cardTotal: 0, total: 0, count: 0 };
  for (const point of points) {
    totals.cashTotal += reportMoneyNumber(point.cashTotal);
    totals.cardTotal += reportMoneyNumber(point.cardTotal);
    totals.total += reportMoneyNumber(point.total);
    totals.count += Number(point.count) || 0;
  }
  return {
    cashTotal: reportMoneyString(totals.cashTotal),
    cardTotal: reportMoneyString(totals.cardTotal),
    total: reportMoneyString(totals.total),
    count: totals.count,
  };
}

function expenseReportAuthorOptions(expenses) {
  const byAuthor = new Map();
  for (const expense of expenses) {
    const id = normalizeText(expense.createdBy);
    if (!id || byAuthor.has(id)) continue;
    byAuthor.set(id, {
      id,
      fullName: expense.createdByName || id,
    });
  }
  return [...byAuthor.values()].sort((left, right) => left.fullName.localeCompare(right.fullName, 'ru'));
}

function buildRunnerReport(users, schedules, month, actor = null) {
  const pointScope = reportPointScopeFor(actor);
  const normalizedMonth = normalizeReportMonth(month);
  const daysInMonth = getDaysInMonth(normalizedMonth);
  const usersById = new Map((Array.isArray(users) ? users : []).map((user) => [user.id, user]));
  const rowsByRunner = new Map();

  for (const { pointId, schedule } of scheduleEntriesForReportMonth(schedules, normalizedMonth)) {
    if (pointScope && !pointScope.has(pointId)) continue;
    const scheduleRows = hydrateScheduleRows(schedule.rows || [], users, daysInMonth, normalizedMonth);
    for (const scheduleRow of scheduleRows) {
      const runner = usersById.get(scheduleRow.employeeId);
      if (!runner || runner.role !== 'runner') continue;
      const rowType = scheduleRowType(scheduleRow, runner);
      if (rowType !== 'runner') continue;
      const hours = runnerHoursForScheduleRow(scheduleRow, daysInMonth);
      if (hours <= 0) continue;

      if (!rowsByRunner.has(runner.id)) {
        rowsByRunner.set(runner.id, {
          employeeId: runner.id,
          fullName: runner.fullName || scheduleRow.employeeName || runner.email || runner.id,
          points: new Map(),
          hoursTotal: 0,
        });
      }

      const row = rowsByRunner.get(runner.id);
      const point = row.points.get(pointId) || {
        pointId,
        pointName: pointName(pointId),
        hours: 0,
      };
      point.hours += hours;
      row.points.set(pointId, point);
      row.hoursTotal += hours;
    }
  }

  const rows = [...rowsByRunner.values()]
    .sort((left, right) => left.fullName.localeCompare(right.fullName, 'ru'))
    .map((row) => ({
      employeeId: row.employeeId,
      fullName: row.fullName,
      points: [...row.points.values()]
        .sort((left, right) => left.pointName.localeCompare(right.pointName, 'ru'))
        .map((point) => ({
          ...point,
          hours: reportMoneyString(point.hours),
        })),
      hoursTotal: reportMoneyString(row.hoursTotal),
    }));

  return {
    id: 'runner-report',
    title: 'Бегунки',
    month: normalizedMonth,
    rows,
    totals: {
      hoursTotal: reportMoneyString(rows.reduce((sum, row) => sum + reportMoneyNumber(row.hoursTotal), 0)),
    },
    generatedAt: new Date().toISOString(),
  };
}

function buildManagementReport(users, schedules, claims, expenses, retailPoints, companies, reports, month, actor = null) {
  const pointScope = reportPointScopeFor(actor);
  const normalizedMonth = normalizeReportMonth(month);
  const normalizedReports = normalizeReports(reports);
  const saved = normalizedReports.managementReport[normalizedMonth] || { rows: {}, updatedAt: '' };
  const manualRows = normalizeManagementReportSavedRows(saved.rows || {});
  const periodEnd = reportMonthEndDate(normalizedMonth);
  const normalizedPoints = normalizeRetailPoints(retailPoints)
    .filter((point) => point.id && point.name && (!pointScope || pointScope.has(point.id)))
    .sort((left, right) => left.name.localeCompare(right.name, 'ru'));
  const normalizedCompanies = normalizeCompanies(companies);
  const employeePayroll = buildEmployeePayrollReport(users, schedules, claims, normalizedMonth, {
    role: 'owner',
    allowedSections: allSectionIds(),
    allowedPoints: allPointIds(),
    allowedReports: allReportIds(),
  });
  const payrollByPoint = managementPayrollByPoint(employeePayroll.rows || []);
  const expensesByPoint = managementExpensesByPoint(users, expenses, normalizedMonth);

  const rows = normalizedPoints.map((point, index) => {
    const manual = manualRows[point.id] || {};
    const payroll = payrollByPoint.get(point.id) || { salary: 0, issued: 0 };
    const pointExpenses = expensesByPoint.get(point.id) || emptyManagementExpenseTotals();
    const salary = payroll.salary;
    const rent = reportMoneyNumber(retailPointCostAt(point.rentCostHistory, periodEnd));
    const utilities = reportMoneyNumber(manual.utilities);
    const repair = pointExpenses.repair;
    const internet = pointExpenses.internet;
    const video = pointExpenses.video;
    const other = pointExpenses.other;
    const accountingPayrollTaxesOther = reportMoneyNumber(manual.accountingPayrollTaxesOther);
    const household = pointExpenses.household;
    const requirementsOffset = reportMoneyNumber(manual.requirementsOffset);
    const manager = reportMoneyNumber(retailPointCostAt(point.managerCostHistory, periodEnd));
    const totalExpenses = salary + rent + utilities + repair + internet + video
      + other + accountingPayrollTaxesOther + household + requirementsOffset + manager;
    const issuedTotal = payroll.issued;
    const revenue = reportMoneyNumber(manual.revenue);
    const averageCheck = issuedTotal > 0 ? Math.round(revenue / issuedTotal) : 0;
    const reward = reportMoneyNumber(manual.reward);
    const additionalIncome = reportMoneyNumber(manual.additionalIncome);
    const company = companyForManagementPoint(point, normalizedCompanies);
    const taxRate = reportMoneyNumber(company?.taxRate || DEFAULT_COMPANY_TAX_RATE);
    const taxes = Math.round(reward * taxRate / 100);
    const profitDistributionRate = reportMoneyNumber(
      point.profitDistributionRate || defaultRetailPointProfitDistributionRate(point),
    );
    const profit = Math.round((reward + additionalIncome - totalExpenses - taxes) * profitDistributionRate / 100);

    return {
      number: index + 1,
      pointId: point.id,
      pointName: point.name,
      address: point.address || '',
      companyId: company?.id || '',
      companyShortName: company?.shortName || company?.name || '',
      taxRate: reportMoneyString(taxRate),
      profitDistributionRate: reportMoneyString(profitDistributionRate),
      salary: reportMoneyString(salary),
      rent: reportMoneyString(rent),
      utilities: manual.utilities || '',
      repair: reportMoneyString(repair),
      internet: reportMoneyString(internet),
      video: reportMoneyString(video),
      other: reportMoneyString(other),
      accountingPayrollTaxesOther: manual.accountingPayrollTaxesOther || '',
      household: reportMoneyString(household),
      requirementsOffset: manual.requirementsOffset || '',
      manager: reportMoneyString(manager),
      totalExpenses: reportMoneyString(totalExpenses),
      issuedTotal: reportMoneyString(issuedTotal),
      revenue: manual.revenue || '',
      averageCheck: reportRoundedString(averageCheck),
      reward: manual.reward || '',
      additionalIncome: manual.additionalIncome || '',
      taxes: reportRoundedString(taxes),
      profit: reportRoundedString(profit),
      notes: manual.notes || {},
    };
  });

  return {
    id: 'management-report',
    title: 'Управленческий отчет',
    month: normalizedMonth,
    rows,
    totals: calculateManagementReportTotals(rows),
    updatedAt: saved.updatedAt || '',
    generatedAt: new Date().toISOString(),
  };
}

function managementPayrollByPoint(rows) {
  const byPoint = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const pointId = normalizeText(row?.pointId);
    if (!pointId) continue;
    const current = byPoint.get(pointId) || { salary: 0, issued: 0 };
    current.salary += reportMoneyNumber(row.payrollFund);
    current.issued += reportMoneyNumber(row.issuedTotal);
    byPoint.set(pointId, current);
  }
  return byPoint;
}

function managementExpensesByPoint(users, expenses, month) {
  const byPoint = new Map();
  for (const expense of Array.isArray(expenses) ? expenses : []) {
    const hydrated = hydrateExpense(expense, users);
    if (expenseReportMonth(hydrated) !== month) continue;
    const pointId = normalizeText(hydrated.pointId);
    if (!pointId) continue;
    const totals = byPoint.get(pointId) || emptyManagementExpenseTotals();
    if (Object.prototype.hasOwnProperty.call(totals, hydrated.expenseType)) {
      totals[hydrated.expenseType] += reportMoneyNumber(hydrated.amount);
    }
    byPoint.set(pointId, totals);
  }
  return byPoint;
}

function emptyManagementExpenseTotals() {
  return {
    household: 0,
    internet: 0,
    video: 0,
    repair: 0,
    other: 0,
  };
}

function companyForManagementPoint(point, companies) {
  const legalEntityKey = normalizeText(point?.legalEntity).toLowerCase();
  if (legalEntityKey) {
    const legalEntityCompany = companies.find((company) => (
      normalizeText(company.shortName).toLowerCase() === legalEntityKey
      || normalizeText(company.name).toLowerCase() === legalEntityKey
    ));
    if (legalEntityCompany) return legalEntityCompany;
  }
  return companies.find((company) => arrayFromInput(company.pointIds || company.points || []).includes(point.id)) || null;
}

function calculateManagementReportTotals(rows) {
  const totals = {
    salary: 0,
    rent: 0,
    utilities: 0,
    repair: 0,
    internet: 0,
    video: 0,
    other: 0,
    accountingPayrollTaxesOther: 0,
    household: 0,
    requirementsOffset: 0,
    manager: 0,
    totalExpenses: 0,
    issuedTotal: 0,
    revenue: 0,
    reward: 0,
    additionalIncome: 0,
    taxes: 0,
    profit: 0,
  };

  for (const row of Array.isArray(rows) ? rows : []) {
    for (const key of Object.keys(totals)) {
      totals[key] += reportMoneyNumber(row[key]);
    }
  }
  totals.averageCheck = totals.issuedTotal > 0 ? Math.round(totals.revenue / totals.issuedTotal) : 0;

  return Object.fromEntries(Object.entries(totals).map(([key, value]) => ([
    key,
    key === 'averageCheck' || key === 'taxes' || key === 'profit'
      ? reportRoundedString(value)
      : reportMoneyString(value),
  ])));
}

function scheduleEntriesForReportMonth(schedules, month) {
  if (!schedules || typeof schedules !== 'object' || Array.isArray(schedules)) return [];
  return Object.entries(schedules).reduce((entries, [key, schedule]) => {
    if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return entries;
    const keyParts = scheduleKeyParts(key);
    const scheduleMonth = normalizeText(schedule.month || keyParts.month);
    if (scheduleMonth !== month) return entries;
    const pointId = normalizeText(schedule.pointId || keyParts.pointId);
    if (!pointId) return entries;
    entries.push({ pointId, schedule });
    return entries;
  }, []);
}

function scheduleKeyParts(key) {
  const match = normalizeText(key).match(/^(.+):(\d{4}-\d{2})$/);
  return match ? { pointId: match[1], month: match[2] } : { pointId: '', month: '' };
}

function runnerHoursForScheduleRow(scheduleRow, daysInMonth) {
  let total = 0;
  for (let day = 1; day <= daysInMonth; day += 1) {
    total += reportMoneyNumber(scheduleRow.days?.[String(day)]?.runnerHours);
  }
  return total;
}

function buildEmployeePayrollReport(users, schedules, claims, month, actor = null) {
  const pointScope = reportPointScopeFor(actor);
  const reportActor = {
    role: 'owner',
    allowedSections: allSectionIds(),
    allowedPoints: allPointIds(),
    allowedReports: allReportIds(),
  };
  const daysInMonth = getDaysInMonth(month);
  const scheduleState = cloneScheduleState(schedules);
  const normalizedClaims = normalizeClaims(claims || []);
  const rows = [];
  const adminOptions = payrollAdminOptions(users, pointScope);

  // Distribute against all schedules before scoping output, so bonuses never move to a visible point.
  applyMonthlyPremiumDistribution(scheduleState, users, month);
  applyMonthlyClaimDistribution(scheduleState, users, normalizedClaims, month);

  for (const point of POINTS) {
    if (pointScope && !pointScope.has(point.id)) continue;
    const key = scheduleKey(point.id, month);
    const saved = scheduleState[key] || {
      pointId: point.id,
      month,
      rows: [],
      removedEmployeeIds: [],
      updatedAt: null,
      updatedBy: null,
    };
    const employeeOptions = scheduleEmployeeOptions(reportActor, users, month, scheduleState, point.id);
    const removedEmployeeSet = new Set(normalizeScheduleRemovedEmployeeIds(saved.removedEmployeeIds));
    let scheduleRows = hydrateScheduleRows(saved.rows || [], users, daysInMonth, month)
      .filter((row) => scheduleRowBelongsToPoint(row, users, point.id));

    for (const employee of employeeOptions) {
      if (removedEmployeeSet.has(employee.id)) continue;
      if (scheduleRows.some((row) => row.employeeId === employee.id)) continue;
      scheduleRows.push({
        id: crypto.randomUUID(),
        employeeId: employee.id,
        employeeName: employee.fullName,
        rowType: employee.rowType || 'employee',
        advanceCard: '',
        salaryCard: '',
        bonusExtra: employee.premium.active || employee.premium.assignedPointId ? employee.premium.amount : '',
        premiumActive: employee.premium.active,
        premiumStartDate: employee.premium.startDate,
        premiumAssignedPointId: employee.premium.assignedPointId || '',
        claims: '',
        claimAssignedPointId: '',
        days: {},
      });
    }

    const scheduleForDistribution = { ...scheduleState, [key]: { ...saved, rows: scheduleRows } };
    scheduleRows = applyPremiumToScheduleRows(scheduleRows, users, scheduleForDistribution, month, point.id);
    scheduleRows = applyClaimsToScheduleRows(scheduleRows, users, scheduleForDistribution, normalizedClaims, month, point.id);

    for (const scheduleRow of scheduleRows) {
      if (!scheduleRow.employeeId) continue;
      const linkedUser = users.find((user) => user.id === scheduleRow.employeeId);
      if (!linkedUser || linkedUser.role !== 'employee') continue;
      const summary = calculateSchedulePayrollSummary(scheduleRow, daysInMonth);
      const pointAdminIds = adminIdsForPoint(adminOptions, point.id);
      rows.push({
        id: `${point.id}:${scheduleRow.employeeId}`,
        employeeId: scheduleRow.employeeId,
        fullName: scheduleRow.employeeName || '',
        pointId: point.id,
        pointName: point.name,
        adminIds: pointAdminIds,
        adminNames: pointAdminIds.map((adminId) => users.find((user) => user.id === adminId)?.fullName || '').filter(Boolean),
        issuedTotal: reportMoneyString(summary.issuedTotal),
        rateFirstHalf: reportMoneyString(summary.rateFirstHalf),
        advanceCard: reportMoneyString(toNumber(scheduleRow.advanceCard)),
        rateSecondHalf: reportMoneyString(summary.rateSecondHalf),
        salaryCard: reportMoneyString(toNumber(scheduleRow.salaryCard)),
        bonus: reportMoneyString(summary.issuedPay),
        premium: reportMoneyString(toNumber(scheduleRow.bonusExtra)),
        claims: reportMoneyString(toNumber(scheduleRow.claims)),
        manualAdvance: scheduleRow.manualAdvance || '',
        advanceTotal: reportMoneyString(summary.advanceTotal),
        salaryTotal: reportMoneyString(summary.salaryTotal),
        payrollFund: reportMoneyString(summary.payrollFund),
      });
    }
  }

  rows.sort((left, right) => (
    left.fullName.localeCompare(right.fullName, 'ru')
    || left.pointName.localeCompare(right.pointName, 'ru')
  ));

  return {
    id: 'employee-payroll',
    title: 'Расчет ЗП сотрудников',
    month,
    rows,
    adminOptions,
    totals: calculateEmployeePayrollReportTotals(rows),
    generatedAt: new Date().toISOString(),
  };
}

// The report edits only the advance on the matching schedule, never a copy of the full timesheet.
function applyEmployeePayrollAdvances(schedules, users, month, changes, actor) {
  if (!Array.isArray(changes) || !changes.length) throw new ApiError(400, 'Нет изменений аванса.');
  const seen = new Set();
  const updatedAt = new Date().toISOString();
  for (const change of changes) {
    const pointId = validatePoint(change?.pointId);
    requireSchedulePointAccess(actor, pointId);
    const user = users.find((item) => item.id === change.employeeId);
    const key = scheduleKey(pointId, month);
    const id = `${key}:${change.employeeId}`;
    if (seen.has(id)) throw new ApiError(400, 'В списке авансов есть повторяющаяся строка.');
    seen.add(id);
    const saved = schedules[key] || { pointId, month, rows: [], removedEmployeeIds: [] };
    const row = saved.rows.find((item) => scheduleUserForRow(item, users)?.id === change.employeeId);
    if (user?.role !== 'employee' || !userAssignedToSchedulePoint(user, pointId)
      || (!row && (isArchivedUser(user) || saved.removedEmployeeIds?.includes(user.id)))) {
      throw new ApiError(403, 'Сотрудник недоступен для этой точки и месяца.');
    }
    if (!Object.hasOwn(change, 'manualAdvance') || !Object.hasOwn(change, 'previous')) {
      throw new ApiError(400, 'Не указано изменение ручного аванса.');
    }
    const manualAdvance = normalizeManualAdvance(change.manualAdvance);
    checkManualAdvanceVersion(row, change.previous);
    if (!row && !manualAdvance) continue;
    if (row) {
      row.manualAdvance = manualAdvance;
    } else if (manualAdvance) {
      saved.rows.push({ id: crypto.randomUUID(), employeeId: user.id, employeeName: user.fullName,
        rowType: 'employee', manualAdvance, days: {} });
    }
    schedules[key] = { ...saved, updatedAt, updatedBy: actor.id };
  }
}

function payrollAdminOptions(users, pointScope = null) {
  return (Array.isArray(users) ? users : [])
    .filter((user) => user?.role === 'admin')
    .map((user) => ({
      id: user.id,
      fullName: user.fullName || user.email || user.id,
      pointIds: normalizeAllowedPoints(user.allowedPoints || []).filter((pointId) => !pointScope || pointScope.has(pointId)),
    }))
    .filter((admin) => !pointScope || admin.pointIds.length > 0)
    .sort((left, right) => left.fullName.localeCompare(right.fullName, 'ru'));
}

function adminIdsForPoint(adminOptions, pointId) {
  return (Array.isArray(adminOptions) ? adminOptions : [])
    .filter((admin) => admin.pointIds.includes(pointId))
    .map((admin) => admin.id);
}

function cloneScheduleState(schedules) {
  if (!schedules || typeof schedules !== 'object' || Array.isArray(schedules)) return {};
  return JSON.parse(JSON.stringify(schedules));
}

function calculateSchedulePayrollSummary(scheduleRow, daysInMonth) {
  let rateFirstHalf = 0;
  let rateSecondHalf = 0;
  let issuedTotal = 0;

  for (let day = 1; day <= daysInMonth; day += 1) {
    const value = scheduleRow.days?.[String(day)] || {};
    const rate = toNumber(value.rateRub);
    const issued = toNumber(value.issuedCount);
    if (day <= 15) {
      rateFirstHalf += rate;
    } else {
      rateSecondHalf += rate;
    }
    issuedTotal += issued;
  }

  const issuedPay = issuedTotal * 5;
  const bonusExtra = toNumber(scheduleRow.bonusExtra);
  const claims = toNumber(scheduleRow.claims);
  const manualAdvance = toNumber(scheduleRow.manualAdvance);
  const accrued = rateSecondHalf + issuedPay + bonusExtra - claims;

  return {
    rateFirstHalf,
    rateSecondHalf,
    issuedTotal,
    issuedPay,
    advanceTotal: rateFirstHalf - toNumber(scheduleRow.advanceCard),
    salaryTotal: accrued - toNumber(scheduleRow.salaryCard) - manualAdvance,
    payrollFund: rateFirstHalf + accrued + manualAdvance,
  };
}

function calculateEmployeePayrollReportTotals(rows) {
  const totals = {
    issuedTotal: 0,
    rateFirstHalf: 0,
    advanceCard: 0,
    rateSecondHalf: 0,
    salaryCard: 0,
    bonus: 0,
    premium: 0,
    claims: 0,
    manualAdvance: 0,
    advanceTotal: 0,
    salaryTotal: 0,
    payrollFund: 0,
  };

  for (const row of rows) {
    for (const key of Object.keys(totals)) {
      totals[key] += toNumber(row[key]);
    }
  }

  return Object.fromEntries(
    Object.entries(totals).map(([key, value]) => [key, reportMoneyString(value)]),
  );
}

function reportMoneyNumber(value) {
  return toNumber(value);
}

function reportMoneyString(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '0';
  return String(Math.round((number + Number.EPSILON) * 100) / 100);
}

function reportRoundedString(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '0';
  return String(Math.round(number));
}

function normalizeAllowedSections(value) {
  const valid = new Set(allSectionIds());
  return arrayFromInput(value).filter((item, index, array) => {
    return valid.has(item) && array.indexOf(item) === index;
  });
}

function normalizeAllowedPoints(value) {
  const valid = new Set(allPointIds());
  return arrayFromInput(value).filter((item, index, array) => {
    return valid.has(item) && array.indexOf(item) === index;
  });
}

function normalizeAllowedPointsForRole(role, value) {
  if (role === 'owner') return allPointIds();
  return normalizeAllowedPoints(value || []);
}

function assertUniqueAdminPointAssignments(users, candidate) {
  if (!candidate || candidate.role !== 'admin') return;
  const candidatePoints = normalizeAllowedPoints(candidate.allowedPoints || []);
  if (!candidatePoints.length) return;
  const candidateId = normalizeText(candidate.id);

  for (const user of Array.isArray(users) ? users : []) {
    if (!user || user.role !== 'admin' || normalizeText(user.id) === candidateId) continue;
    const duplicatePoint = normalizeAllowedPoints(user.allowedPoints || [])
      .find((pointId) => candidatePoints.includes(pointId));
    if (duplicatePoint) {
      throw new ApiError(409, `Торговая точка ${pointName(duplicatePoint)} уже закреплена за администратором ${user.fullName}.`);
    }
  }
}

function arrayFromInput(value) {
  if (Array.isArray(value)) return value.map((item) => normalizeText(item)).filter(Boolean);
  if (value === null || value === undefined || value === '') return [];
  return [normalizeText(value)].filter(Boolean);
}

function allSectionIds() {
  return ACCESS_SECTIONS.map((section) => section.id);
}

function allPointIds() {
  return POINTS.map((point) => point.id);
}

function normalizeDateInput(value) {
  const date = normalizeText(value);
  if (!date) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new ApiError(400, 'Дата начала работы должна быть в формате ГГГГ-ММ-ДД.');
  }
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new ApiError(400, 'Укажите корректную дату начала работы.');
  }
  return date;
}

function parseBoolean(value) {
  return value === true || value === 'true' || value === 'yes' || value === '1';
}

function validateNewPassword(password) {
  if (password.length < 10) {
    throw new ApiError(400, 'Новый пароль должен быть не короче 10 символов.');
  }
  if (!/[a-zа-я]/i.test(password) || !/\d/.test(password)) {
    throw new ApiError(400, 'Новый пароль должен содержать буквы и цифры.');
  }
}

function validatePasswordResetEmail(input) {
  const email = normalizeEmail(input.email);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 180) {
    throw new ApiError(400, 'Укажите корректный email для восстановления пароля.');
  }
  return email;
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function createCaptchaChallenge() {
  const left = crypto.randomInt(2, 10);
  const right = crypto.randomInt(2, 10);
  const operation = crypto.randomInt(2) === 0 ? '+' : '-';
  const operands = operation === '-' && right > left
    ? { left: right, right: left }
    : { left, right };
  const issuedAt = Date.now();
  const payload = {
    v: 1,
    ...operands,
    operation,
    issuedAt,
    expiresAt: issuedAt + CAPTCHA_TTL_MS,
    nonce: crypto.randomBytes(12).toString('base64url'),
  };
  return {
    token: signCaptchaPayload(payload),
    question: `${payload.left} ${payload.operation} ${payload.right} = ?`,
    expiresAt: new Date(payload.expiresAt).toISOString(),
  };
}

function verifyCaptcha(token, answer) {
  const payload = parseCaptchaToken(token);
  if (!payload || Date.now() > Number(payload.expiresAt || 0)) {
    throw new ApiError(400, 'Captcha устарела. Обновите проверку и попробуйте снова.');
  }
  const expected = payload.operation === '-'
    ? Number(payload.left) - Number(payload.right)
    : Number(payload.left) + Number(payload.right);
  const normalizedAnswer = Number(String(answer || '').trim().replace(',', '.'));
  if (!Number.isFinite(normalizedAnswer) || normalizedAnswer !== expected) {
    throw new ApiError(400, 'Captcha решена неверно.');
  }
  return true;
}

function signCaptchaPayload(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', captchaSecret())
    .update(body)
    .digest('base64url');
  return `${body}.${signature}`;
}

function parseCaptchaToken(token) {
  const [body, signature] = String(token || '').split('.');
  if (!body || !signature) return null;
  const expectedSignature = crypto
    .createHmac('sha256', captchaSecret())
    .update(body)
    .digest('base64url');
  const actual = Buffer.from(signature);
  const expected = Buffer.from(expectedSignature);
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function captchaSecret() {
  return process.env.CAPTCHA_SECRET
    || process.env.SUPABASE_SERVICE_ROLE_KEY
    || process.env.SUPABASE_SERVICE_KEY
    || 'crmzona-development-captcha-secret';
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const iterations = 150000;
  const digest = 'sha256';
  const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, digest).toString('hex');
  return { algorithm: 'pbkdf2', digest, iterations, salt, hash };
}

function verifyPassword(password, record) {
  if (!record || record.algorithm !== 'pbkdf2') return false;
  const actual = crypto.pbkdf2Sync(password, record.salt, record.iterations, 32, record.digest);
  const expected = Buffer.from(record.hash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function generatePassword(length = 14) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%';
  let password = '';
  for (let index = 0; index < length; index += 1) {
    password += alphabet[crypto.randomInt(alphabet.length)];
  }
  return password;
}

async function sendPasswordEmail(store, { to, fullName, password, role, purpose = 'created', requireDelivery = false }) {
  const subject = purpose === 'reset'
    ? 'Новый пароль для сайта графиков работ'
    : 'Пароль для сайта графиков работ';
  const text = [
    `Здравствуйте, ${fullName}.`,
    '',
    purpose === 'reset'
      ? 'Для вашего аккаунта на сайте графиков работ сгенерирован новый пароль.'
      : 'Ваш аккаунт на сайте графиков работ создан.',
    `Email: ${to}`,
    `Пароль: ${password}`,
    `Тип доступа: ${ROLE_LABELS[role]}`,
    '',
    'После входа откройте личный кабинет и замените пароль.',
  ].join('\n');
  return sendPlainEmail(store, {
    to,
    subject,
    text,
    missingConfigReason: 'SMTP не настроен.',
    requireDelivery,
  });
}

async function sendTaskNotificationEmail(store, { task, assignee, author }) {
  if (!assignee?.email) {
    return {
      status: 'skipped',
      sourceUnavailable: true,
      reason: 'У назначенного сотрудника не указан email.',
    };
  }
  const subject = `Новая задача: ${task.title}`;
  const attachmentsCount = normalizeTaskAttachments(task.attachments).length;
  const text = [
    `Здравствуйте, ${assignee.fullName}.`,
    '',
    'В CRMZona App для вас создана новая задача.',
    '',
    `Тема: ${task.title}`,
    `Автор: ${author.fullName || author.email || 'Не указан'}`,
    `Приоритет: ${taskPriorityLabel(task.priority)}`,
    `Дедлайн: ${task.deadline ? formatDateForEmail(task.deadline) : 'не указан'}`,
    attachmentsCount ? `Файлы: ${attachmentsCount}` : '',
    '',
    'Что нужно сделать:',
    task.description || 'Описание не заполнено.',
    '',
    'Откройте раздел "Задачи" на сайте, чтобы посмотреть карточку задачи и вложения.',
  ].filter((line) => line !== '').join('\n');
  return sendPlainEmail(store, {
    to: assignee.email,
    subject,
    text,
    missingConfigReason: 'SMTP не настроен.',
  });
}

async function sendPlainEmail(store, { to, subject, text, missingConfigReason = 'SMTP не настроен.', requireDelivery = false }) {
  const from = process.env.SMTP_FROM || process.env.SMTP_USER || 'no-reply@localhost';
  const message = makeEmailMessage({ from, to, subject, text });
  const failed = (reason) => requireDelivery
    ? { status: 'failed', sourceUnavailable: true, reason }
    : writeOutbox(store, message, to, reason);
  if (process.env.MAIL_TRANSPORT === 'gmail-api') {
    try {
      return await sendGmailMessage(message);
    } catch (error) {
      return failed(error.message);
    }
  }
  const config = smtpConfig();

  if (!config) {
    return failed(missingConfigReason);
  }

  try {
    await sendSmtpMessage(config, { from, to, message });
    return { status: 'sent', sourceUnavailable: false };
  } catch (error) {
    return failed(`SMTP недоступен: ${error.message}`);
  }
}

function smtpConfig() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_PORT) return null;
  const port = Number(process.env.SMTP_PORT);
  return {
    host: process.env.SMTP_HOST,
    port,
    secure: process.env.SMTP_SECURE === 'true' || port === 465,
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    startTls: process.env.SMTP_STARTTLS !== 'false',
  };
}

function makeEmailMessage({ from, to, subject, text }) {
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
  const body = text.replace(/\r?\n/g, '\r\n');
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    body,
  ].join('\r\n');
}

function formatDateForEmail(value) {
  const date = normalizeDateInput(value);
  if (!date) return '';
  return new Intl.DateTimeFormat('ru-RU').format(new Date(`${date}T00:00:00`));
}

function writeOutbox(store, message, to, reason) {
  const safeName = to.replace(/[^a-z0-9@._-]+/gi, '_');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `${stamp}-${safeName}.eml`;
  if (!store.dataDir) {
    const fallbackDir = path.join(os.tmpdir(), 'smart-schedule-outbox');
    const fallbackPath = path.join(fallbackDir, fileName);
    fs.mkdirSync(fallbackDir, { recursive: true });
    fs.writeFileSync(fallbackPath, message, 'utf8');
    return {
      status: 'outbox',
      sourceUnavailable: true,
      reason: `${reason} Постоянный локальный outbox недоступен в serverless-окружении.`,
      outboxPath: displayPath(fallbackPath),
    };
  }
  const primaryPath = path.join(store.dataDir, 'outbox', fileName);

  try {
    fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
    fs.writeFileSync(primaryPath, message, 'utf8');
    return {
      status: 'outbox',
      sourceUnavailable: true,
      reason,
      outboxPath: displayPath(primaryPath),
    };
  } catch (error) {
    const fallbackDir = path.join(os.tmpdir(), 'smart-schedule-outbox');
    const fallbackPath = path.join(fallbackDir, fileName);
    fs.mkdirSync(fallbackDir, { recursive: true });
    fs.writeFileSync(fallbackPath, message, 'utf8');
    return {
      status: 'outbox',
      sourceUnavailable: true,
      reason: `${reason} Рабочий outbox недоступен: ${error.message}`,
      outboxPath: displayPath(fallbackPath),
    };
  }
}

function displayPath(filePath) {
  const relative = path.relative(ROOT_DIR, filePath);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    return relative;
  }
  return filePath;
}

function sendSmtpMessage(config, { from, to, message }) {
  return new Promise((resolve, reject) => {
    const socket = config.secure
      ? tls.connect({ host: config.host, port: config.port, servername: config.host })
      : net.connect({ host: config.host, port: config.port });
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error('таймаут подключения к SMTP'));
    }, 15000);

    socket.once(config.secure ? 'secureConnect' : 'connect', async () => {
      try {
        await expectSmtp(socket, [220]);
        let ehlo = await smtpCommand(socket, 'EHLO localhost', [250]);

        if (!config.secure && config.startTls && /STARTTLS/i.test(ehlo.text)) {
          await smtpCommand(socket, 'STARTTLS', [220]);
          const secureSocket = tls.connect({ socket, servername: config.host });
          await waitForSecureConnect(secureSocket);
          ehlo = await smtpCommand(secureSocket, 'EHLO localhost', [250]);
          await sendAuthenticatedMail(secureSocket, config, from, to, message);
        } else {
          await sendAuthenticatedMail(socket, config, from, to, message);
        }

        clearTimeout(timeout);
        resolve();
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
    socket.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function sendAuthenticatedMail(socket, config, from, to, message) {
  if (config.user || config.pass) {
    await smtpCommand(socket, 'AUTH LOGIN', [334]);
    await smtpCommand(socket, Buffer.from(config.user).toString('base64'), [334]);
    await smtpCommand(socket, Buffer.from(config.pass).toString('base64'), [235]);
  }
  await smtpCommand(socket, `MAIL FROM:<${extractEmail(from)}>`, [250]);
  await smtpCommand(socket, `RCPT TO:<${extractEmail(to)}>`, [250, 251]);
  await smtpCommand(socket, 'DATA', [354]);
  const wait = expectSmtp(socket, [250]);
  socket.write(`${dotStuff(message)}\r\n.\r\n`);
  await wait;
  await smtpCommand(socket, 'QUIT', [221, 250]).catch(() => {});
  socket.end();
}

function waitForSecureConnect(socket) {
  return new Promise((resolve, reject) => {
    socket.once('secureConnect', resolve);
    socket.once('error', reject);
  });
}

function smtpCommand(socket, command, expectedCodes) {
  const wait = expectSmtp(socket, expectedCodes);
  socket.write(`${command}\r\n`);
  return wait;
}

function expectSmtp(socket, expectedCodes) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('таймаут ответа SMTP'));
    }, 15000);
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/).filter(Boolean);
      const finalLine = lines.find((line) => /^\d{3} /.test(line));
      if (!finalLine) return;
      const code = Number(finalLine.slice(0, 3));
      cleanup();
      if (expectedCodes.includes(code)) {
        resolve({ code, text: buffer });
      } else {
        reject(new Error(`SMTP вернул ${code}: ${finalLine.slice(4)}`));
      }
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.on('error', onError);
  });
}

function dotStuff(message) {
  return message.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

function extractEmail(value) {
  const match = String(value).match(/<([^>]+)>/);
  return match ? match[1] : String(value).trim();
}

function publicDelivery(delivery) {
  return {
    status: delivery.status,
    sourceUnavailable: delivery.sourceUnavailable,
    reason: delivery.reason,
    outboxPath: delivery.outboxPath,
  };
}

async function resetUserPasswordAsOwner(store, actor, userId) {
  requireRole(actor, ['owner']);
  const target = await maybeAwait(store.getUserById(userId));
  if (!target) {
    throw new ApiError(404, 'Пользователь не найден.');
  }
  if (target.role === 'owner') {
    throw new ApiError(403, 'Пароль владельца можно менять только из личного кабинета владельца.');
  }
  if (isArchivedUser(target)) {
    throw new ApiError(400, 'Сначала верните сотрудника из архива.');
  }

  const password = generatePassword();
  const user = await maybeAwait(store.updatePassword(target.id, password, actor.id));
  await maybeAwait(store.deleteUserSessions(target.id));
  const emailDelivery = await sendPasswordEmail(store, {
    to: user.email,
    fullName: user.fullName,
    password,
    role: user.role,
    purpose: 'reset',
  });
  await maybeAwait(store.audit('employee.password_reset_by_manager', {
    userId: user.id,
    email: user.email,
    delivery: emailDelivery,
  }, actor.id));

  return {
    user,
    password,
    emailDelivery,
  };
}

async function archiveUserInStore(store, actor, userId, archived) {
  if (!canManageUsers(actor)) {
    throw new ApiError(403, 'Недостаточно прав.');
  }
  const users = await maybeAwait(store.listUsers());
  const target = users.find((user) => user.id === userId);
  if (!target) {
    throw new ApiError(404, 'Пользователь не найден.');
  }
  if (target.id === actor.id) {
    throw new ApiError(400, 'Нельзя перенести в архив свою учетную запись.');
  }
  if (target.role === 'owner') {
    throw new ApiError(400, 'Владельца нельзя перенести в архив.');
  }

  const nextArchived = Boolean(archived);
  const currentArchived = isArchivedUser(target);
  if (nextArchived === currentArchived) {
    return sanitizeUser(target);
  }

  const now = new Date().toISOString();
  target.archivedAt = nextArchived ? now : '';
  target.archivedBy = nextArchived ? actor.id : '';
  target.updatedAt = now;
  await maybeAwait(store.saveUsers(users));
  if (nextArchived) {
    await maybeAwait(store.deleteUserSessions(userId));
  }
  await maybeAwait(store.audit(nextArchived ? 'user.archived' : 'user.unarchived', {
    userId,
    email: target.email,
  }, actor.id));
  return sanitizeUser(target);
}

function sanitizeUser(user) {
  return {
    id: user.id,
    fullName: user.fullName,
    lastName: user.lastName || '',
    firstName: user.firstName || '',
    middleName: user.middleName || '',
    phone: user.phone,
    email: user.email,
    position: user.position || '',
    officialSalary: user.officialSalary || '',
    unofficialSalary: isEmployeeLikeRole(user.role) ? '' : user.unofficialSalary || '',
    hireDate: user.hireDate || '',
    officialEmployment: Boolean(user.officialEmployment),
    premiumEnabled: parseBoolean(user.premiumEnabled),
    premiumAmount: user.premiumAmount || '',
    premiumStartDate: user.premiumStartDate || '',
    premiumHistory: premiumHistoryForUser(user),
    employeeDocuments: normalizeEmployeeDocuments(user.employeeDocuments)
      .map((document) => sanitizeEmployeeDocument(document, user.id)),
    role: user.role,
    roleLabel: ROLE_LABELS[user.role] || user.role,
    allowedSections: effectiveAllowedSections(user),
    allowedPoints: normalizeAllowedPointsForRole(user.role, user.allowedPoints || []),
    allowedReports: effectiveAllowedReports(user),
    archived: isArchivedUser(user),
    archivedAt: normalizeText(user.archivedAt),
    archivedBy: normalizeText(user.archivedBy),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function isArchivedUser(user) {
  return Boolean(normalizeText(user?.archivedAt));
}

function taskAssigneeOptions(users) {
  return users
    .filter((user) => !isArchivedUser(user))
    .filter((user) => user && normalizeText(user.id))
    .map((user) => ({
      id: user.id,
      fullName: user.fullName || user.email || user.id,
      email: user.email || '',
      role: user.role || 'employee',
      roleLabel: ROLE_LABELS[user.role] || user.role || '',
    }))
    .sort((left, right) => left.fullName.localeCompare(right.fullName, 'ru'));
}

function normalizeEmployeeDocuments(documents) {
  if (!Array.isArray(documents)) return [];
  return documents
    .filter((document) => document && normalizeText(document.id))
    .map((document) => {
      const type = normalizeText(document.type);
      const typeMeta = EMPLOYEE_DOCUMENT_TYPES.find((item) => item.value === type);
      return {
        id: normalizeText(document.id),
        type: typeMeta?.value || type || 'other',
        typeLabel: typeMeta?.label || normalizeText(document.typeLabel) || 'Прочие документы',
        fileName: safeFileName(document.fileName || document.originalFileName || 'document.pdf'),
        originalFileName: safeFileName(document.originalFileName || document.fileName || 'document.pdf'),
        mimeType: normalizeText(document.mimeType) || 'application/octet-stream',
        size: Number(document.size) || 0,
        googleDrive: document.googleDrive || null,
        storedFile: normalizeStoredEmployeeDocumentFile(document.storedFile),
        createdAt: document.createdAt || '',
        createdBy: normalizeText(document.createdBy),
        createdByName: normalizeText(document.createdByName),
      };
    });
}

function sanitizeEmployeeDocument(document, userId = '') {
  const normalized = normalizeEmployeeDocuments([document])[0] || {};
  const hasLocalFile = Boolean(normalized.storedFile?.base64);
  return {
    id: normalized.id,
    type: normalized.type,
    typeLabel: normalized.typeLabel,
    fileName: normalized.fileName,
    originalFileName: normalized.originalFileName,
    mimeType: normalized.mimeType,
    size: normalized.size,
    googleDrive: normalized.googleDrive || {
      status: 'unknown',
      fileId: '',
      webViewLink: '',
      reason: 'Статус Google Drive неизвестен.',
    },
    localUrl: hasLocalFile && userId
      ? `/api/users/${encodeURIComponent(userId)}/documents/${encodeURIComponent(normalized.id)}/file`
      : '',
    createdAt: normalized.createdAt,
    createdByName: normalized.createdByName,
  };
}

function employeeStoredDocumentFile(upload) {
  return {
    fileName: upload.archiveName || upload.fileName,
    mimeType: upload.mimeType,
    size: upload.size,
    base64: upload.buffer.toString('base64'),
  };
}

function normalizeStoredEmployeeDocumentFile(value) {
  if (!value || typeof value !== 'object') return null;
  const base64 = normalizeText(value.base64);
  if (!base64 || !/^[a-z0-9+/=\s]+$/i.test(base64)) return null;
  return {
    fileName: safeFileName(value.fileName || 'document.pdf'),
    mimeType: normalizeText(value.mimeType) || 'application/octet-stream',
    size: Number(value.size) || Buffer.from(base64.replace(/\s+/g, ''), 'base64').length,
    base64: base64.replace(/\s+/g, ''),
  };
}

function employeeDocumentFileFromUsers(users, userId, documentId) {
  const target = users.find((user) => user.id === userId);
  if (!target) throw new ApiError(404, 'Пользователь не найден.');
  const document = normalizeEmployeeDocuments(target.employeeDocuments)
    .find((item) => item.id === documentId);
  if (!document) throw new ApiError(404, 'Документ не найден.');
  const storedFile = normalizeStoredEmployeeDocumentFile(document.storedFile);
  if (!storedFile?.base64) {
    throw new ApiError(404, 'Файл хранится только в Google Drive или недоступен на сайте.');
  }
  return {
    document: sanitizeEmployeeDocument(document, target.id),
    fileName: storedFile.fileName || document.fileName,
    mimeType: storedFile.mimeType || document.mimeType,
    buffer: Buffer.from(storedFile.base64, 'base64'),
  };
}

function normalizeRetailPoints(points, options = {}) {
  const includeDefaults = options.includeDefaults !== false;
  const byId = new Map();
  if (includeDefaults) {
    for (const point of DEFAULT_RETAIL_POINTS) {
      byId.set(point.id, normalizeRetailPoint(point));
    }
  }
  if (Array.isArray(points)) {
    for (const point of points) {
      const normalized = normalizeRetailPoint(point);
      if (normalized.id) byId.set(normalized.id, normalized);
    }
  }
  return [...byId.values()];
}

let retailPointSeedCache = null;

function loadRetailPointSeeds() {
  if (retailPointSeedCache) return retailPointSeedCache;
  try {
    const records = JSON.parse(fs.readFileSync(RETAIL_POINT_SEED_FILE, 'utf8'));
    retailPointSeedCache = Array.isArray(records)
      ? records.map(normalizeRetailPointSeed).filter(Boolean)
      : [];
  } catch {
    retailPointSeedCache = [];
  }
  return retailPointSeedCache;
}

function normalizeRetailPointSeed(record) {
  const name = normalizeText(record?.name);
  if (!name) return null;
  return normalizeRetailPoint({
    ...record,
    id: normalizeText(record?.id) || retailPointSeedId(name),
  });
}

function retailPointSeedId(name) {
  return `retail_seed_${crypto.createHash('sha1').update(name).digest('hex').slice(0, 12)}`;
}

function mergeRetailPointSeeds(points) {
  const normalized = normalizeRetailPoints(points);
  const byId = new Map(normalized.map((point) => [point.id, point]));
  const byName = new Map(normalized.map((point) => [retailPointSeedKey(point.name), point]));
  let changed = false;

  for (const seed of loadRetailPointSeeds()) {
    if (!seed.name) continue;
    const existing = byId.get(seed.id) || byName.get(retailPointSeedKey(seed.name));
    if (existing) {
      if (fillRetailPointFromSeed(existing, seed)) {
        changed = true;
      }
      continue;
    }

    const point = normalizeRetailPoint({
      ...seed,
      documents: [],
      createdAt: seed.createdAt || new Date(0).toISOString(),
      updatedAt: seed.updatedAt || new Date(0).toISOString(),
    });
    normalized.push(point);
    byId.set(point.id, point);
    byName.set(retailPointSeedKey(point.name), point);
    changed = true;
  }

  return { points: normalized, changed };
}

function fillRetailPointFromSeed(target, seed) {
  let changed = false;
  if (!target.rentCostHistory.length && fillBlankRetailPointField(target, 'rentCost', seed.rentCost)) {
    target.rentCostHistory = seed.rentCostHistory.map((entry) => ({ ...entry }));
    changed = true;
  }
  for (const key of ['address', 'landlord', 'legalEntity', 'profitDistributionRate', 'ownerName', 'phone', 'email', 'comment']) {
    if (fillBlankRetailPointField(target, key, seed[key])) changed = true;
  }
  for (const key of ['provider', 'payment', 'contractNumber', 'contractHolder', 'tariff', 'login', 'password']) {
    if (fillBlankRetailPointField(target.internet, key, seed.internet?.[key])) changed = true;
    if (fillBlankRetailPointField(target.video, key, seed.video?.[key])) changed = true;
  }
  if (changed) {
    target.updatedAt = target.updatedAt || new Date(0).toISOString();
  }
  return changed;
}

function fillBlankRetailPointField(target, key, value) {
  if (!target) return false;
  const current = normalizeText(target[key]);
  const next = normalizeText(value);
  if (current || !next) return false;
  target[key] = next;
  return true;
}

function retailPointSeedKey(value) {
  return normalizeText(value).toLowerCase();
}

async function syncRuntimePointsFromStore(store) {
  try {
    const points = mergeRetailPointSeeds(await maybeAwait(store.loadJson('retail_points.json', DEFAULT_RETAIL_POINTS))).points;
    syncRuntimePoints(points);
  } catch {
    syncRuntimePoints(DEFAULT_RETAIL_POINTS);
  }
}

function syncRuntimePoints(points) {
  const normalized = normalizeRetailPoints(points);
  POINTS.splice(0, POINTS.length, ...normalized.map((point) => ({
    id: point.id,
    name: point.name,
  })));
}

const RETAIL_POINT_COST_FIELDS = ['rentCost', 'managerCost'];
const RETAIL_POINT_COST_LABELS = { rentCost: 'Стоимость аренды', managerCost: 'Стоимость услуг управляющего' };
const RETAIL_POINT_DATE_FORMAT = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' });

function initializeRetailPointCostHistories(points) {
  if (!Array.isArray(points)) throw new ApiError(503, 'Список торговых точек недоступен.');
  return points.map((point) => ({ ...point,
    rentCostHistory: retailPointCostHistory(point, 'rentCost'),
    managerCostHistory: retailPointCostHistory(point, 'managerCost'),
  }));
}

function retailPointCostDefaultsMissing(points) {
  return Array.isArray(points) && points.some((point) => RETAIL_POINT_COST_FIELDS.some((field) => (
    !Object.prototype.hasOwnProperty.call(point, `${field}History`)
  )));
}

function retailPointCostDate(value) {
  try {
    return normalizeConstantDate(value);
  } catch (error) {
    throw new ApiError(400, error.message.replace(/константы/g, 'стоимости'));
  }
}

function retailPointCostHistory(point, field) {
  const history = point?.[`${field}History`];
  if (history !== undefined) {
    if (!Array.isArray(history)) throw new ApiError(503, 'История стоимости торговой точки повреждена.');
    const dates = new Set();
    return history.map((entry) => {
      const effectiveDate = retailPointCostDate(entry?.effectiveDate);
      if (dates.has(effectiveDate)) throw new ApiError(503, 'В истории стоимости повторяется дата применения.');
      dates.add(effectiveDate);
      return { effectiveDate, value: normalizeRequiredNumber(entry?.value, RETAIL_POINT_COST_LABELS[field]),
        createdAt: normalizeText(entry?.createdAt), createdBy: normalizeText(entry?.createdBy) };
    }).sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate));
  }
  // Freeze legacy values once; future changes never depend on a global constant or the point name.
  const value = field === 'managerCost' ? '14000' : normalizeOptionalNumber(point?.rentCost, 'Стоимость аренды');
  const entries = value === '' ? [] : [{ value, effectiveDate: '2026-01-01', createdAt: '', createdBy: 'system' }];
  if (field === 'managerCost' && normalizeText(point?.name).toLowerCase().replace(/[\s_]+/g, '') === 'лайкововодомат') {
    entries.unshift({ value: '0', effectiveDate: '2026-07-01', createdAt: '', createdBy: 'system' });
  }
  return entries;
}

function retailPointCostAt(history, date, fallback = '0') {
  return history.find((entry) => entry.effectiveDate <= date)?.value ?? fallback;
}

function retailPointCostsForCreate(input, actor) {
  const result = {};
  for (const field of RETAIL_POINT_COST_FIELDS) {
    const value = normalizeOptionalNumber(input[field], RETAIL_POINT_COST_LABELS[field]);
    const effectiveDate = normalizeText(input[`${field}EffectiveDate`]);
    if (effectiveDate && value === '') throw new ApiError(400, `${RETAIL_POINT_COST_LABELS[field]} должно быть заполнено.`);
    result[`${field}History`] = value === '' ? retailPointCostHistory({ name: input.name }, field) : [{
      value, effectiveDate: retailPointCostDate(effectiveDate || '2026-01-01'),
      createdAt: new Date().toISOString(), createdBy: actor.id,
    }];
  }
  return result;
}

function retailPointCostsForUpdate(target, patch, actor) {
  const result = {};
  for (const field of RETAIL_POINT_COST_FIELDS) {
    const history = retailPointCostHistory(target, field);
    const hasValue = Object.prototype.hasOwnProperty.call(patch, field);
    const effectiveDate = normalizeText(patch[`${field}EffectiveDate`]);
    if (hasValue && !effectiveDate && normalizeText(patch[field]) === target[field]) {
      result[`${field}History`] = history;
      continue;
    }
    if (hasValue || effectiveDate) {
      const value = normalizeRequiredNumber(patch[field], RETAIL_POINT_COST_LABELS[field]);
      // Unchanged scalar fields from older clients must not replace dated history.
      if (effectiveDate || value !== target[field]) {
        const date = retailPointCostDate(effectiveDate);
        if (history.some((entry) => entry.effectiveDate === date)) {
          throw new ApiError(409, `${RETAIL_POINT_COST_LABELS[field]}: на эту дату уже назначено значение.`);
        }
        history.push({ value, effectiveDate: date, createdAt: new Date().toISOString(), createdBy: actor.id });
        history.sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate));
      }
    }
    result[`${field}History`] = history;
  }
  return result;
}

function retailPointCostChanges(patch) {
  return RETAIL_POINT_COST_FIELDS.filter((field) => normalizeText(patch[`${field}EffectiveDate`]))
    .map((field) => ({ field, effectiveDate: patch[`${field}EffectiveDate`], value: patch[field] }));
}

function normalizeRetailPoint(point) {
  const rentCostHistory = retailPointCostHistory(point, 'rentCost');
  const managerCostHistory = retailPointCostHistory(point, 'managerCost');
  const today = RETAIL_POINT_DATE_FORMAT.format(new Date());
  const normalized = {
    id: normalizeText(point?.id),
    name: normalizeText(point?.name),
    address: normalizeText(point?.address),
    landlord: normalizeText(point?.landlord),
    legalEntity: normalizeText(point?.legalEntity),
    rentCost: retailPointCostAt(rentCostHistory, today, ''),
    managerCost: retailPointCostAt(managerCostHistory, today, ''),
    rentCostHistory,
    managerCostHistory,
    profitDistributionRate: normalizePercentage(
      point?.profitDistributionRate,
      'Коэф. распределения прибыли',
      defaultRetailPointProfitDistributionRate(point),
    ),
    ownerName: normalizeText(point?.ownerName),
    phone: normalizeText(point?.phone),
    email: normalizeEmail(point?.email),
    comment: normalizeText(point?.comment),
    curatorAdminId: normalizeText(point?.curatorAdminId),
    internet: normalizeRetailPointInternet(point?.internet || point || {}),
    video: normalizeRetailPointVideo(point?.video || point || {}),
    documents: normalizeRetailPointDocuments(point?.documents),
    createdAt: point?.createdAt || '',
    updatedAt: point?.updatedAt || '',
    updatedBy: normalizeText(point?.updatedBy),
  };
  return normalized;
}

function retailPointProfitDistributionDefaultsMissing(points) {
  return Array.isArray(points) && points.some((point) => (
    normalizeText(point?.id || point?.name)
    && !normalizeText(point?.profitDistributionRate)
  ));
}

function defaultRetailPointProfitDistributionRate(point) {
  const keyCandidates = [
    point?.id,
    point?.name,
  ].map(retailPointProfitDistributionKey);
  return keyCandidates.some((key) => HALF_PROFIT_RETAIL_POINT_NAMES.has(key))
    ? '50'
    : DEFAULT_RETAIL_POINT_PROFIT_DISTRIBUTION_RATE;
}

function retailPointProfitDistributionKey(value) {
  return normalizeText(value).toLowerCase().replace(/ё/g, 'е');
}

function sanitizeRetailPoint(point) {
  const normalized = normalizeRetailPoint(point);
  return {
    ...normalized,
    curatorAdminName: normalizeText(point?.curatorAdminName),
    documents: normalized.documents.map(sanitizeRetailPointDocument),
  };
}

function hydrateRetailPoint(point, users) {
  const sanitized = sanitizeRetailPoint(point);
  const admin = retailPointAdminUsers(users).find((user) => (
    normalizeAllowedPoints(user.allowedPoints || []).includes(sanitized.id)
  ));
  return {
    ...sanitized,
    curatorAdminId: admin ? admin.id : '',
    curatorAdminName: admin ? admin.fullName : '',
  };
}

function normalizeRetailPointDocuments(documents) {
  if (!Array.isArray(documents)) return [];
  return documents
    .filter((document) => document && normalizeText(document.id))
    .map((document) => ({
      id: normalizeText(document.id),
      fileName: safeFileName(document.fileName || document.originalFileName || 'document.pdf'),
      originalFileName: safeFileName(document.originalFileName || document.fileName || 'document.pdf'),
      mimeType: normalizeText(document.mimeType) || 'application/octet-stream',
      size: Number(document.size) || 0,
      googleDrive: document.googleDrive || null,
      createdAt: document.createdAt || '',
      createdBy: normalizeText(document.createdBy),
      createdByName: normalizeText(document.createdByName),
    }));
}

function sanitizeRetailPointDocument(document) {
  const normalized = normalizeRetailPointDocuments([document])[0] || {};
  return {
    id: normalized.id,
    fileName: normalized.fileName,
    originalFileName: normalized.originalFileName,
    mimeType: normalized.mimeType,
    size: normalized.size,
    googleDrive: normalized.googleDrive || {
      status: 'unknown',
      fileId: '',
      webViewLink: '',
      reason: 'Статус Google Drive неизвестен.',
    },
    createdAt: normalized.createdAt,
    createdByName: normalized.createdByName,
  };
}

function normalizeCompanies(companies, options = {}) {
  const includeDefaults = options.includeDefaults !== false;
  const byId = new Map();
  if (includeDefaults) {
    for (const company of DEFAULT_COMPANIES) {
      byId.set(company.id, normalizeCompany(company));
    }
  }
  if (Array.isArray(companies)) {
    for (const company of companies) {
      const normalized = normalizeCompany(company);
      if (normalized.id) byId.set(normalized.id, normalized);
    }
  }
  return [...byId.values()];
}

function normalizeCompany(company) {
  return {
    id: normalizeText(company?.id),
    name: normalizeText(company?.name),
    shortName: normalizeText(company?.shortName),
    taxRate: normalizePercentage(company?.taxRate, 'Ставка налога', DEFAULT_COMPANY_TAX_RATE),
    legalAddress: normalizeText(company?.legalAddress),
    contractCity: normalizeText(company?.contractCity),
    actualAddress: normalizeText(company?.actualAddress),
    postalAddress: normalizeText(company?.postalAddress),
    inn: normalizeText(company?.inn),
    ogrnip: normalizeText(company?.ogrnip || company?.ogrn),
    okpo: normalizeText(company?.okpo),
    okato: normalizeText(company?.okato),
    oktmo: normalizeText(company?.oktmo),
    okved: normalizeText(company?.okved),
    director: normalizeText(company?.director || company?.ownerName),
    phone: normalizeText(company?.phone),
    email: normalizeEmail(company?.email),
    bankName: normalizeText(company?.bankName),
    bankBik: normalizeText(company?.bankBik || company?.bik),
    bankAccount: normalizeText(company?.bankAccount || company?.account),
    bankCorrespondentAccount: normalizeText(company?.bankCorrespondentAccount || company?.correspondentAccount),
    bankInn: normalizeText(company?.bankInn),
    bankKpp: normalizeText(company?.bankKpp),
    pointIds: normalizeAllowedPoints(company?.pointIds || company?.points || []),
    documents: normalizeCompanyDocuments(company?.documents),
    createdAt: company?.createdAt || '',
    updatedAt: company?.updatedAt || '',
    updatedBy: normalizeText(company?.updatedBy),
  };
}

function companyTaxDefaultsMissing(companies) {
  return Array.isArray(companies) && companies.some((company) => (
    normalizeText(company?.id || company?.shortName || company?.name)
    && !normalizeText(company?.taxRate)
  ));
}

function hydrateCompany(company) {
  const normalized = normalizeCompany(company);
  return {
    ...normalized,
    pointNames: normalized.pointIds.map(pointName).filter(Boolean),
    documents: normalized.documents.map(sanitizeCompanyDocument),
  };
}

function normalizeCompanyDocuments(documents) {
  if (!Array.isArray(documents)) return [];
  return documents
    .filter((document) => document && normalizeText(document.id))
    .map((document) => ({
      id: normalizeText(document.id),
      fileName: safeFileName(document.fileName || document.originalFileName || 'document.pdf'),
      originalFileName: safeFileName(document.originalFileName || document.fileName || 'document.pdf'),
      mimeType: normalizeText(document.mimeType) || 'application/octet-stream',
      size: Number(document.size) || 0,
      googleDrive: document.googleDrive || null,
      createdAt: document.createdAt || '',
      createdBy: normalizeText(document.createdBy),
      createdByName: normalizeText(document.createdByName),
    }));
}

function sanitizeCompanyDocument(document) {
  const normalized = normalizeCompanyDocuments([document])[0] || {};
  return {
    id: normalized.id,
    fileName: normalized.fileName,
    originalFileName: normalized.originalFileName,
    mimeType: normalized.mimeType,
    size: normalized.size,
    googleDrive: normalized.googleDrive || {
      status: 'unknown',
      fileId: '',
      webViewLink: '',
      reason: 'Статус Google Drive неизвестен.',
    },
    createdAt: normalized.createdAt,
    createdByName: normalized.createdByName,
  };
}

function normalizeDevelopmentProposals(proposals) {
  if (!Array.isArray(proposals)) return [];
  const normalized = [];
  for (const proposal of proposals) {
    const item = normalizeDevelopmentProposal(proposal);
    if (item.id) normalized.push(item);
  }
  return normalized;
}

function normalizeDevelopmentProposal(proposal) {
  const status = normalizeDevelopmentStatus(proposal?.status || 'new');
  return {
    id: normalizeText(proposal?.id),
    title: normalizeText(proposal?.title),
    description: normalizeText(proposal?.description),
    status,
    statusLabel: developmentStatusLabel(status),
    ownerComment: normalizeText(proposal?.ownerComment),
    codexTask: normalizeText(proposal?.codexTask),
    attachments: normalizeDevelopmentAttachments(proposal?.attachments),
    createdBy: normalizeText(proposal?.createdBy),
    createdByName: normalizeText(proposal?.createdByName),
    createdAt: proposal?.createdAt || '',
    updatedAt: proposal?.updatedAt || '',
    updatedBy: normalizeText(proposal?.updatedBy),
  };
}

function sanitizeDevelopmentProposal(proposal, actor = null) {
  const normalized = normalizeDevelopmentProposal(proposal);
  return {
    ...normalized,
    canDelete: actor ? canDeleteDevelopmentProposal(actor, normalized) : false,
    attachments: normalized.attachments.map((attachment) => sanitizeDevelopmentAttachment(attachment, normalized.id)),
  };
}

function normalizeDevelopmentAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((attachment) => attachment && normalizeText(attachment.id))
    .map((attachment) => ({
      id: normalizeText(attachment.id),
      fileName: safeFileName(attachment.fileName || attachment.originalFileName || 'attachment.pdf'),
      originalFileName: safeFileName(attachment.originalFileName || attachment.fileName || 'attachment.pdf'),
      mimeType: normalizeText(attachment.mimeType) || 'application/octet-stream',
      size: Number(attachment.size) || 0,
      googleDrive: attachment.googleDrive || null,
      storedFile: normalizeStoredDevelopmentAttachmentFile(attachment.storedFile),
      createdAt: attachment.createdAt || '',
      createdBy: normalizeText(attachment.createdBy),
      createdByName: normalizeText(attachment.createdByName),
    }));
}

function sanitizeDevelopmentAttachment(attachment, proposalId = '') {
  const normalized = normalizeDevelopmentAttachments([attachment])[0] || {};
  const hasLocalFile = Boolean(normalized.storedFile?.base64);
  return {
    id: normalized.id,
    fileName: normalized.fileName,
    originalFileName: normalized.originalFileName,
    mimeType: normalized.mimeType,
    size: normalized.size,
    googleDrive: normalized.googleDrive || {
      status: 'unknown',
      fileId: '',
      webViewLink: '',
      reason: 'Статус Google Drive неизвестен.',
    },
    localUrl: hasLocalFile && proposalId
      ? `/api/development/${encodeURIComponent(proposalId)}/attachments/${encodeURIComponent(normalized.id)}/file`
      : '',
    createdAt: normalized.createdAt,
    createdByName: normalized.createdByName,
  };
}

function developmentStoredAttachmentFile(upload) {
  return {
    fileName: upload.archiveName || upload.fileName,
    mimeType: upload.mimeType,
    size: upload.size,
    base64: upload.buffer.toString('base64'),
  };
}

function normalizeStoredDevelopmentAttachmentFile(value) {
  if (!value || typeof value !== 'object') return null;
  const base64 = normalizeText(value.base64);
  if (!base64 || !/^[a-z0-9+/=\s]+$/i.test(base64)) return null;
  return {
    fileName: safeFileName(value.fileName || 'attachment.pdf'),
    mimeType: normalizeText(value.mimeType) || 'application/octet-stream',
    size: Number(value.size) || Buffer.from(base64.replace(/\s+/g, ''), 'base64').length,
    base64: base64.replace(/\s+/g, ''),
  };
}

function developmentAttachmentFileFromProposals(proposals, proposalId, attachmentId) {
  const proposal = normalizeDevelopmentProposals(proposals).find((item) => item.id === proposalId);
  if (!proposal) throw new ApiError(404, 'Предложение не найдено.');
  const attachment = normalizeDevelopmentAttachments(proposal.attachments)
    .find((item) => item.id === attachmentId);
  if (!attachment) throw new ApiError(404, 'Файл не найден.');
  const storedFile = normalizeStoredDevelopmentAttachmentFile(attachment.storedFile);
  if (!storedFile?.base64) {
    throw new ApiError(404, 'Файл хранится только в Google Drive или недоступен на сайте.');
  }
  return {
    proposal,
    attachment: sanitizeDevelopmentAttachment(attachment, proposal.id),
    fileName: storedFile.fileName || attachment.fileName,
    mimeType: storedFile.mimeType || attachment.mimeType,
    buffer: Buffer.from(storedFile.base64, 'base64'),
  };
}

function normalizeTasks(tasks) {
  if (!Array.isArray(tasks)) return [];
  const normalized = [];
  for (const task of tasks) {
    const item = normalizeTaskRecord(task);
    if (item.id) normalized.push(item);
  }
  return normalized;
}

function normalizeTaskRecord(task) {
  const priority = normalizeTaskPriority(task?.priority || 'normal');
  return {
    id: normalizeText(task?.id),
    title: normalizeText(task?.title),
    assigneeId: normalizeText(task?.assigneeId),
    priority,
    priorityLabel: taskPriorityLabel(priority),
    deadline: normalizeDateInput(task?.deadline),
    description: normalizeText(task?.description),
    createdBy: normalizeText(task?.createdBy),
    createdByName: normalizeText(task?.createdByName),
    createdAt: task?.createdAt || '',
    updatedAt: task?.updatedAt || '',
    updatedBy: normalizeText(task?.updatedBy),
    attachments: normalizeTaskAttachments(task?.attachments),
  };
}

function hydrateTask(task, users) {
  const normalized = normalizeTaskRecord(task);
  const author = users.find((user) => user.id === normalized.createdBy);
  const assignee = users.find((user) => user.id === normalized.assigneeId);
  return {
    ...normalized,
    createdByName: author ? author.fullName : normalized.createdByName || '',
    assigneeName: assignee ? assignee.fullName : '',
    assigneeRoleLabel: assignee ? ROLE_LABELS[assignee.role] || assignee.role : '',
    attachments: normalized.attachments.map((attachment) => sanitizeTaskAttachment(attachment, normalized.id)),
  };
}

async function createTaskAttachments(actor, task, inputAttachments) {
  const attachments = [];
  for (const item of normalizeTaskAttachmentInputs(inputAttachments)) {
    const upload = normalizeTaskAttachmentUpload(item);
    upload.archiveName = taskAttachmentArchiveName(upload);
    const googleDrive = await archiveTaskAttachmentToGoogleDrive(upload, task);
    attachments.push({
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      storedFile: googleDrive.status === 'uploaded' ? null : taskStoredAttachmentFile(upload),
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    });
  }
  return attachments;
}

function normalizeTaskAttachmentInputs(value) {
  return normalizeRepairAttachmentInputs(value);
}

function normalizeTaskAttachmentUpload(input) {
  return normalizeDevelopmentAttachmentUpload(input);
}

function normalizeTaskAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((attachment) => attachment && normalizeText(attachment.id))
    .map((attachment) => ({
      id: normalizeText(attachment.id),
      fileName: safeFileName(attachment.fileName || attachment.originalFileName || 'attachment.pdf'),
      originalFileName: safeFileName(attachment.originalFileName || attachment.fileName || 'attachment.pdf'),
      mimeType: normalizeText(attachment.mimeType) || 'application/octet-stream',
      size: Number(attachment.size) || 0,
      googleDrive: attachment.googleDrive || null,
      storedFile: normalizeStoredTaskAttachmentFile(attachment.storedFile),
      createdAt: attachment.createdAt || '',
      createdBy: normalizeText(attachment.createdBy),
      createdByName: normalizeText(attachment.createdByName),
    }));
}

function sanitizeTaskAttachment(attachment, taskId = '') {
  const normalized = normalizeTaskAttachments([attachment])[0] || {};
  const hasLocalFile = Boolean(normalized.storedFile?.base64);
  return {
    id: normalized.id,
    fileName: normalized.fileName,
    originalFileName: normalized.originalFileName,
    mimeType: normalized.mimeType,
    size: normalized.size,
    googleDrive: normalized.googleDrive || {
      status: 'unknown',
      fileId: '',
      webViewLink: '',
      reason: 'Статус Google Drive неизвестен.',
    },
    localUrl: hasLocalFile && taskId
      ? `/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(normalized.id)}/file`
      : '',
    createdAt: normalized.createdAt,
    createdByName: normalized.createdByName,
  };
}

function taskStoredAttachmentFile(upload) {
  return {
    fileName: upload.archiveName || upload.fileName,
    mimeType: upload.mimeType,
    size: upload.size,
    base64: upload.buffer.toString('base64'),
  };
}

function normalizeStoredTaskAttachmentFile(value) {
  return normalizeStoredDevelopmentAttachmentFile(value);
}

function taskAttachmentFileFromTask(task, attachmentId) {
  const attachment = normalizeTaskAttachments(task?.attachments)
    .find((item) => item.id === attachmentId);
  if (!attachment) throw new ApiError(404, 'Файл не найден.');
  const storedFile = normalizeStoredTaskAttachmentFile(attachment.storedFile);
  if (!storedFile?.base64) {
    throw new ApiError(404, 'Файл хранится только в Google Drive или недоступен на сайте.');
  }
  return {
    task,
    attachment: sanitizeTaskAttachment(attachment, task.id),
    fileName: storedFile.fileName || attachment.fileName,
    mimeType: storedFile.mimeType || attachment.mimeType,
    buffer: Buffer.from(storedFile.base64, 'base64'),
  };
}

function normalizeRequests(requests) {
  if (!Array.isArray(requests)) return [];
  const normalized = [];
  for (const request of requests) {
    const item = normalizeRequestRecord(request);
    if (item.id) normalized.push(item);
  }
  return normalized;
}

function normalizeRequestRecord(request) {
  const urgency = normalizeRequestUrgency(request?.urgency || request?.priority || 'normal');
  const type = normalizeRequestType(request?.type || 'purchase');
  const status = normalizeRequestStatus(request?.status || 'new');
  return {
    id: normalizeText(request?.id),
    number: Number.isFinite(Number(request?.number)) && Number(request?.number) > 0 ? Number(request.number) : 0,
    date: normalizeDateInput(request?.date || String(request?.createdAt || '').slice(0, 10)),
    pointId: normalizeText(request?.pointId),
    urgency,
    urgencyLabel: requestUrgencyLabel(urgency),
    type,
    typeLabel: requestTypeLabel(type),
    title: normalizeText(request?.title),
    description: normalizeText(request?.description),
    status,
    statusLabel: requestStatusLabel(status),
    createdBy: normalizeText(request?.createdBy),
    createdByName: normalizeText(request?.createdByName),
    createdAt: request?.createdAt || '',
    updatedAt: request?.updatedAt || '',
    updatedBy: normalizeText(request?.updatedBy),
    attachments: normalizeRequestAttachments(request?.attachments),
  };
}

function hydrateRequest(request, users) {
  const normalized = normalizeRequestRecord(request);
  const author = users.find((user) => user.id === normalized.createdBy);
  return {
    ...normalized,
    pointName: pointName(normalized.pointId),
    createdByName: author ? author.fullName : normalized.createdByName || '',
    attachments: normalized.attachments.map((attachment) => sanitizeRequestAttachment(attachment, normalized.id)),
  };
}

function nextRequestNumber(requests) {
  return normalizeRequests(requests).reduce((max, request) => Math.max(max, request.number || 0), 0) + 1;
}

function requestSortTime(request) {
  return new Date(request.createdAt || request.date || 0).getTime() || request.number || 0;
}

async function createRequestAttachments(actor, request, inputAttachments) {
  const attachments = [];
  for (const item of normalizeRequestAttachmentInputs(inputAttachments)) {
    const upload = normalizeRequestAttachmentUpload(item);
    upload.archiveName = requestAttachmentArchiveName(upload);
    const googleDrive = await archiveRequestAttachmentToGoogleDrive(upload, request);
    attachments.push({
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      storedFile: googleDrive.status === 'uploaded' ? null : requestStoredAttachmentFile(upload),
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    });
  }
  return attachments;
}

function normalizeRequestAttachmentInputs(value) {
  return normalizeRepairAttachmentInputs(value);
}

function normalizeRequestAttachmentUpload(input) {
  return normalizeDevelopmentAttachmentUpload(input);
}

function normalizeRequestAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((attachment) => attachment && normalizeText(attachment.id))
    .map((attachment) => ({
      id: normalizeText(attachment.id),
      fileName: safeFileName(attachment.fileName || attachment.originalFileName || 'attachment.pdf'),
      originalFileName: safeFileName(attachment.originalFileName || attachment.fileName || 'attachment.pdf'),
      mimeType: normalizeText(attachment.mimeType) || 'application/octet-stream',
      size: Number(attachment.size) || 0,
      googleDrive: attachment.googleDrive || null,
      storedFile: normalizeStoredRequestAttachmentFile(attachment.storedFile),
      createdAt: attachment.createdAt || '',
      createdBy: normalizeText(attachment.createdBy),
      createdByName: normalizeText(attachment.createdByName),
    }));
}

function sanitizeRequestAttachment(attachment, requestId = '') {
  const normalized = normalizeRequestAttachments([attachment])[0] || {};
  const hasLocalFile = Boolean(normalized.storedFile?.base64);
  return {
    id: normalized.id,
    fileName: normalized.fileName,
    originalFileName: normalized.originalFileName,
    mimeType: normalized.mimeType,
    size: normalized.size,
    googleDrive: normalized.googleDrive || {
      status: 'unknown',
      fileId: '',
      webViewLink: '',
      reason: 'Статус Google Drive неизвестен.',
    },
    localUrl: hasLocalFile && requestId
      ? `/api/requests/${encodeURIComponent(requestId)}/attachments/${encodeURIComponent(normalized.id)}/file`
      : '',
    createdAt: normalized.createdAt,
    createdByName: normalized.createdByName,
  };
}

function requestStoredAttachmentFile(upload) {
  return {
    fileName: upload.archiveName || upload.fileName,
    mimeType: upload.mimeType,
    size: upload.size,
    base64: upload.buffer.toString('base64'),
  };
}

function normalizeStoredRequestAttachmentFile(value) {
  return normalizeStoredDevelopmentAttachmentFile(value);
}

function requestAttachmentFileFromRequest(request, attachmentId) {
  const attachment = normalizeRequestAttachments(request?.attachments)
    .find((item) => item.id === attachmentId);
  if (!attachment) throw new ApiError(404, 'Файл не найден.');
  const storedFile = normalizeStoredRequestAttachmentFile(attachment.storedFile);
  if (!storedFile?.base64) {
    throw new ApiError(404, 'Файл хранится только в Google Drive или недоступен на сайте.');
  }
  return {
    request,
    attachment: sanitizeRequestAttachment(attachment, request.id),
    fileName: storedFile.fileName || attachment.fileName,
    mimeType: storedFile.mimeType || attachment.mimeType,
    buffer: Buffer.from(storedFile.base64, 'base64'),
  };
}

async function createRepairAttachments(actor, repair, inputAttachments) {
  const attachments = [];
  for (const item of normalizeRepairAttachmentInputs(inputAttachments)) {
    const upload = normalizeRepairAttachmentUpload(item);
    upload.archiveName = repairAttachmentArchiveName(upload);
    const googleDrive = await archiveRepairAttachmentToGoogleDrive(upload, repair);
    attachments.push({
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      storedFile: googleDrive.status === 'uploaded' ? null : repairStoredAttachmentFile(upload),
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    });
  }
  return attachments;
}

function normalizeRepairAttachmentInputs(value) {
  if (!value) return [];
  const attachments = Array.isArray(value) ? value.filter(Boolean) : [value];
  if (attachments.length > 5) {
    throw new ApiError(400, 'К одной заявке можно прикрепить не больше 5 файлов.');
  }
  return attachments;
}

function normalizeRepairAttachmentUpload(input) {
  return normalizeDevelopmentAttachmentUpload(input);
}

function normalizeRepairAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((attachment) => attachment && normalizeText(attachment.id))
    .map((attachment) => ({
      id: normalizeText(attachment.id),
      fileName: safeFileName(attachment.fileName || attachment.originalFileName || 'attachment.pdf'),
      originalFileName: safeFileName(attachment.originalFileName || attachment.fileName || 'attachment.pdf'),
      mimeType: normalizeText(attachment.mimeType) || 'application/octet-stream',
      size: Number(attachment.size) || 0,
      googleDrive: attachment.googleDrive || null,
      storedFile: normalizeStoredRepairAttachmentFile(attachment.storedFile),
      createdAt: attachment.createdAt || '',
      createdBy: normalizeText(attachment.createdBy),
      createdByName: normalizeText(attachment.createdByName),
    }));
}

function sanitizeRepairAttachment(attachment, repairId = '') {
  const normalized = normalizeRepairAttachments([attachment])[0] || {};
  const hasLocalFile = Boolean(normalized.storedFile?.base64);
  return {
    id: normalized.id,
    fileName: normalized.fileName,
    originalFileName: normalized.originalFileName,
    mimeType: normalized.mimeType,
    size: normalized.size,
    googleDrive: normalized.googleDrive || {
      status: 'unknown',
      fileId: '',
      webViewLink: '',
      reason: 'Статус Google Drive неизвестен.',
    },
    localUrl: hasLocalFile && repairId
      ? `/api/repairs/${encodeURIComponent(repairId)}/attachments/${encodeURIComponent(normalized.id)}/file`
      : '',
    createdAt: normalized.createdAt,
    createdByName: normalized.createdByName,
  };
}

function repairStoredAttachmentFile(upload) {
  return {
    fileName: upload.archiveName || upload.fileName,
    mimeType: upload.mimeType,
    size: upload.size,
    base64: upload.buffer.toString('base64'),
  };
}

function normalizeStoredRepairAttachmentFile(value) {
  return normalizeStoredDevelopmentAttachmentFile(value);
}

function repairAttachmentFileFromRepair(repair, attachmentId) {
  const attachment = normalizeRepairAttachments(repair?.attachments)
    .find((item) => item.id === attachmentId);
  if (!attachment) throw new ApiError(404, 'Файл не найден.');
  const storedFile = normalizeStoredRepairAttachmentFile(attachment.storedFile);
  if (!storedFile?.base64) {
    throw new ApiError(404, 'Файл хранится только в Google Drive или недоступен на сайте.');
  }
  return {
    repair,
    attachment: sanitizeRepairAttachment(attachment, repair.id),
    fileName: storedFile.fileName || attachment.fileName,
    mimeType: storedFile.mimeType || attachment.mimeType,
    buffer: Buffer.from(storedFile.base64, 'base64'),
  };
}

async function createClaimAttachments(actor, claim, inputAttachments) {
  const attachments = [];
  for (const item of normalizeClaimAttachmentInputs(inputAttachments)) {
    const upload = normalizeClaimAttachmentUpload(item);
    upload.archiveName = claimAttachmentArchiveName(upload);
    const googleDrive = await archiveClaimAttachmentToGoogleDrive(upload, claim);
    attachments.push({
      id: upload.id,
      fileName: upload.archiveName,
      originalFileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      googleDrive,
      storedFile: googleDrive.status === 'uploaded' ? null : claimStoredAttachmentFile(upload),
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      createdByName: actor.fullName,
    });
  }
  return attachments;
}

function normalizeClaimAttachmentInputs(value) {
  return normalizeRepairAttachmentInputs(value);
}

function normalizeClaimAttachmentUpload(input) {
  return normalizeDevelopmentAttachmentUpload(input);
}

function normalizeClaimAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((attachment) => attachment && normalizeText(attachment.id))
    .map((attachment) => ({
      id: normalizeText(attachment.id),
      fileName: safeFileName(attachment.fileName || attachment.originalFileName || 'attachment.pdf'),
      originalFileName: safeFileName(attachment.originalFileName || attachment.fileName || 'attachment.pdf'),
      mimeType: normalizeText(attachment.mimeType) || 'application/octet-stream',
      size: Number(attachment.size) || 0,
      googleDrive: attachment.googleDrive || null,
      storedFile: normalizeStoredClaimAttachmentFile(attachment.storedFile),
      createdAt: attachment.createdAt || '',
      createdBy: normalizeText(attachment.createdBy),
      createdByName: normalizeText(attachment.createdByName),
    }));
}

function sanitizeClaimAttachment(attachment, claimId = '') {
  const normalized = normalizeClaimAttachments([attachment])[0] || {};
  const hasLocalFile = Boolean(normalized.storedFile?.base64);
  return {
    id: normalized.id,
    fileName: normalized.fileName,
    originalFileName: normalized.originalFileName,
    mimeType: normalized.mimeType,
    size: normalized.size,
    googleDrive: normalized.googleDrive || {
      status: 'unknown',
      fileId: '',
      webViewLink: '',
      reason: 'Статус Google Drive неизвестен.',
    },
    localUrl: hasLocalFile && claimId
      ? `/api/claims/${encodeURIComponent(claimId)}/attachments/${encodeURIComponent(normalized.id)}/file`
      : '',
    createdAt: normalized.createdAt,
    createdByName: normalized.createdByName,
  };
}

function claimStoredAttachmentFile(upload) {
  return {
    fileName: upload.archiveName || upload.fileName,
    mimeType: upload.mimeType,
    size: upload.size,
    base64: upload.buffer.toString('base64'),
  };
}

function normalizeStoredClaimAttachmentFile(value) {
  return normalizeStoredDevelopmentAttachmentFile(value);
}

function claimAttachmentFileFromClaim(claim, attachmentId) {
  const attachment = normalizeClaimAttachments(claim?.attachments)
    .find((item) => item.id === attachmentId);
  if (!attachment) throw new ApiError(404, 'Файл не найден.');
  const storedFile = normalizeStoredClaimAttachmentFile(attachment.storedFile);
  if (!storedFile?.base64) {
    throw new ApiError(404, 'Файл хранится только в Google Drive или недоступен на сайте.');
  }
  return {
    claim,
    attachment: sanitizeClaimAttachment(attachment, claim.id),
    fileName: storedFile.fileName || attachment.fileName,
    mimeType: storedFile.mimeType || attachment.mimeType,
    buffer: Buffer.from(storedFile.base64, 'base64'),
  };
}

function normalizeClaims(claims) {
  if (!Array.isArray(claims)) return [];
  const normalized = [];
  for (const claim of claims) {
    try {
      const item = normalizeClaimRecord(claim);
      if (item.id) normalized.push(item);
    } catch {
      // Ignore malformed legacy rows instead of blocking the whole directory.
    }
  }
  return normalized;
}

function normalizeClaimRecord(claim) {
  const status = normalizeClaimStatus(claim?.status || 'withheld');
  const date = normalizeDateInput(claim?.date || claim?.claimDate);
  const legacyResolutionDate = status === 'withheld' ? date : '';
  const resolutionDate = normalizeDateInput(
    claim?.resolutionDate
      || claim?.withheldDate
      || claim?.annulledDate
      || claim?.decisionDate
      || legacyResolutionDate,
  );
  return {
    id: normalizeText(claim?.id),
    date,
    amount: normalizeOptionalNumber(claim?.amount, 'Сумма претензии'),
    pointId: POINTS.some((point) => point.id === claim?.pointId) ? claim.pointId : '',
    claimNumber: normalizeLimitedText(claim?.claimNumber, 120, 'Номер претензии'),
    company: normalizeLimitedText(claim?.company, 160, 'Компания'),
    status,
    statusLabel: claimStatusLabel(status),
    resolutionDate: claimRequiresResolutionDate(status) ? resolutionDate : '',
    resolutionDateLabel: claimResolutionDateLabel(status),
    guiltyEmployeeId: normalizeText(claim?.guiltyEmployeeId),
    guiltyEmployeeName: normalizeLimitedText(claim?.guiltyEmployeeName, 120, 'Виновный сотрудник'),
    comment: normalizeLimitedText(claim?.comment, 1000, 'Комментарий'),
    attachments: normalizeClaimAttachments(claim?.attachments),
    createdBy: normalizeText(claim?.createdBy),
    createdByName: normalizeLimitedText(claim?.createdByName, 120, 'Автор'),
    createdAt: claim?.createdAt || '',
    updatedAt: claim?.updatedAt || '',
    updatedBy: normalizeText(claim?.updatedBy),
  };
}

function scrubForLog(details) {
  if (!details || typeof details !== 'object') return details;
  return JSON.parse(JSON.stringify(details, (key, value) => {
    if (/password|pass|token|session/i.test(key)) return '[redacted]';
    return value;
  }));
}

function roleOptions() {
  return Object.entries(ROLE_LABELS).map(([value, label]) => ({ value, label }));
}

function employeeRoleOptions() {
  return ['employee', 'admin', 'installer', 'partner', 'runner'].map((value) => ({ value, label: ROLE_LABELS[value] }));
}

function retailPointAdminUsers(users) {
  return (Array.isArray(users) ? users : [])
    .filter((user) => user.role === 'admin' && !isArchivedUser(user))
    .sort((left, right) => left.fullName.localeCompare(right.fullName, 'ru'));
}

function retailPointAdminOptions(users) {
  return retailPointAdminUsers(users).map((user) => ({
    id: user.id,
    fullName: user.fullName,
    email: user.email,
  }));
}

function retailPointCompanyOptions(companies, actor = null) {
  const source = actor
    ? visibleCompaniesForActor(actor, normalizeCompanies(companies))
    : normalizeCompanies(companies);
  const byValue = new Map();

  for (const company of source) {
    const value = normalizeText(company.shortName || company.name);
    if (!value) continue;
    const key = value.toLowerCase();
    if (!byValue.has(key)) {
      byValue.set(key, {
        value,
        label: value,
        companyId: company.id,
        shortName: company.shortName || '',
        name: company.name || '',
      });
    }
  }

  return [...byValue.values()].sort((left, right) => left.label.localeCompare(right.label, 'ru'));
}

function validatePointAndMonth(pointId, month) {
  if (!POINTS.some((point) => point.id === pointId)) {
    throw new ApiError(400, 'Неизвестная торговая точка.');
  }
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) {
    throw new ApiError(400, 'Укажите месяц в формате ГГГГ-ММ.');
  }
  getDaysInMonth(month);
}

function validatePoint(pointId) {
  if (!POINTS.some((point) => point.id === pointId)) {
    throw new ApiError(400, 'Неизвестная торговая точка.');
  }
  return pointId;
}

function pointName(pointId) {
  const point = POINTS.find((item) => item.id === pointId);
  return point ? point.name : pointId;
}

function repairStatusLabel(status) {
  return REPAIR_STATUSES.find((item) => item.value === status)?.label || status;
}

function repairPriorityLabel(priority) {
  return REPAIR_PRIORITIES.find((item) => item.value === priority)?.label || priority;
}

function validateRepairRequest(input) {
  const pointId = validatePoint(input.pointId);
  const title = normalizeText(input.title);
  const description = normalizeText(input.description);
  const priority = normalizeRepairPriority(input.priority || 'normal');

  if (!title) {
    throw new ApiError(400, 'Укажите тему заявки.');
  }
  if (title.length > 120) {
    throw new ApiError(400, 'Тема заявки слишком длинная.');
  }
  if (!description) {
    throw new ApiError(400, 'Опишите, что нужно отремонтировать.');
  }
  if (description.length > 1000) {
    throw new ApiError(400, 'Описание заявки слишком длинное.');
  }

  return { pointId, title, description, priority };
}

function validateRepairPatch(input) {
  return {
    status: normalizeRepairStatus(input.status),
  };
}

function normalizeRepairStatus(status) {
  const value = normalizeText(status);
  if (!REPAIR_STATUSES.some((item) => item.value === value)) {
    throw new ApiError(400, 'Неизвестный статус заявки.');
  }
  return value;
}

function normalizeRepairPriority(priority) {
  const value = normalizeText(priority);
  if (!REPAIR_PRIORITIES.some((item) => item.value === value)) {
    throw new ApiError(400, 'Неизвестная срочность заявки.');
  }
  return value;
}

function validateRetailPointRecord(input, users = []) {
  const name = normalizeText(input.name);
  if (!name) {
    throw new ApiError(400, 'Укажите название торговой точки.');
  }
  if (name.length > 120) {
    throw new ApiError(400, 'Название торговой точки слишком длинное.');
  }
  const email = normalizeEmail(input.email);
  if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 180)) {
    throw new ApiError(400, 'Укажите корректный email торговой точки.');
  }
  const phone = normalizeText(input.phone);
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 18 || !/^[+\d\s().-]+$/.test(phone)) {
      throw new ApiError(400, 'Укажите корректный телефон торговой точки.');
    }
  }
  const curatorAdminId = '';

  return {
    name,
    address: normalizeLimitedText(input.address, 240, 'Адрес помещения'),
    landlord: normalizeLimitedText(input.landlord, 160, 'Арендодатель'),
    legalEntity: normalizeLimitedText(input.legalEntity, 160, 'Юр.лицо'),
    rentCost: normalizeOptionalNumber(input.rentCost, 'Стоимость аренды'),
    profitDistributionRate: normalizePercentage(
      input.profitDistributionRate,
      'Коэф. распределения прибыли',
      defaultRetailPointProfitDistributionRate(input),
    ),
    ownerName: normalizeLimitedText(input.ownerName, 160, 'Имя собственника'),
    phone,
    email,
    comment: normalizeLimitedText(input.comment, 1000, 'Комментарий'),
    curatorAdminId,
    internet: normalizeRetailPointInternet(input.internet || input),
    video: normalizeRetailPointVideo(input.video || input),
  };
}

function normalizeRetailPointInternet(input) {
  return {
    provider: normalizeLimitedText(input.provider, 160, 'Провайдер'),
    payment: normalizePointPayment(input.payment),
    contractNumber: normalizeLimitedText(input.contractNumber, 120, 'Номер договора/л/с'),
    contractHolder: normalizeLimitedText(input.contractHolder, 160, 'На ком договор'),
    tariff: normalizeLimitedText(input.tariff, 160, 'Тариф'),
    login: normalizeLimitedText(input.login, 160, 'Логин'),
    password: normalizeLimitedText(input.password, 160, 'Пароль'),
  };
}

function normalizeRetailPointVideo(input) {
  return {
    operator: normalizeLimitedText(input.operator, 160, 'Оператор видеонаблюдения'),
    camerasCount: normalizeOptionalInteger(input.camerasCount, 'Кол-во камер'),
    contractNumber: normalizeLimitedText(input.contractNumber, 120, 'Номер договора'),
    contractHolder: normalizeLimitedText(input.contractHolder, 160, 'На ком договор'),
    tariff: normalizeLimitedText(input.tariff, 160, 'Тариф'),
    login: normalizeLimitedText(input.login, 160, 'Логин'),
    password: normalizeLimitedText(input.password, 160, 'Пароль'),
  };
}

function normalizePointPayment(value) {
  const payment = normalizeText(value);
  if (!payment) return '';
  if (!POINT_PAYMENT_METHODS.some((item) => item.value === payment)) {
    throw new ApiError(400, 'Выберите способ оплаты интернета.');
  }
  return payment;
}

function normalizeLimitedText(value, maxLength, label) {
  const text = normalizeText(value);
  if (text.length > maxLength) {
    throw new ApiError(400, `${label} слишком длинное.`);
  }
  return text;
}

function validateCompanyRecord(input) {
  const name = normalizeLimitedText(input.name, 240, 'Полное наименование');
  const shortName = normalizeLimitedText(input.shortName, 120, 'Краткое наименование');
  if (!name) {
    throw new ApiError(400, 'Укажите полное наименование компании.');
  }
  if (!shortName) {
    throw new ApiError(400, 'Укажите краткое наименование компании.');
  }

  const email = normalizeEmail(input.email);
  if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 180)) {
    throw new ApiError(400, 'Укажите корректный email компании.');
  }

  const phone = normalizeText(input.phone);
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 18 || !/^[+\d\s().-]+$/.test(phone)) {
      throw new ApiError(400, 'Укажите корректный телефон компании.');
    }
  }

  return {
    name,
    shortName,
    taxRate: normalizePercentage(input.taxRate, 'Ставка налога', DEFAULT_COMPANY_TAX_RATE),
    legalAddress: normalizeLimitedText(input.legalAddress, 300, 'Юридический адрес'),
    contractCity: normalizeLimitedText(input.contractCity, 120, 'Место заключения (город)'),
    actualAddress: normalizeLimitedText(input.actualAddress, 300, 'Фактический адрес'),
    postalAddress: normalizeLimitedText(input.postalAddress, 300, 'Почтовый адрес'),
    inn: normalizeLimitedText(input.inn, 32, 'ИНН'),
    ogrnip: normalizeLimitedText(input.ogrnip || input.ogrn, 32, 'ОГРНИП/ОГРН'),
    okpo: normalizeLimitedText(input.okpo, 32, 'ОКПО'),
    okato: normalizeLimitedText(input.okato, 32, 'ОКАТО'),
    oktmo: normalizeLimitedText(input.oktmo, 32, 'ОКТМО'),
    okved: normalizeLimitedText(input.okved, 64, 'ОКВЭД'),
    director: normalizeLimitedText(input.director, 160, 'Руководитель'),
    phone,
    email,
    bankName: normalizeLimitedText(input.bankName, 180, 'Банк'),
    bankBik: normalizeLimitedText(input.bankBik || input.bik, 32, 'БИК'),
    bankAccount: normalizeLimitedText(input.bankAccount || input.account, 40, 'Расчетный счет'),
    bankCorrespondentAccount: normalizeLimitedText(input.bankCorrespondentAccount || input.correspondentAccount, 40, 'Корреспондентский счет'),
    bankInn: normalizeLimitedText(input.bankInn, 32, 'ИНН банка'),
    bankKpp: normalizeLimitedText(input.bankKpp, 32, 'КПП банка'),
    pointIds: normalizeAllowedPoints(input.pointIds || []),
  };
}

function companyDuplicateMatches(existing, company) {
  const left = normalizeCompany(existing);
  const right = normalizeCompany(company);
  return Boolean(
    (left.shortName && right.shortName && left.shortName.toLowerCase() === right.shortName.toLowerCase())
    || (left.name && right.name && left.name.toLowerCase() === right.name.toLowerCase())
    || (left.inn && right.inn && left.inn === right.inn)
  );
}

function assertUniqueCompanyPointAssignments(companies, candidate, exceptCompanyId = '') {
  const candidateId = normalizeText(exceptCompanyId || candidate?.id);
  const pointIds = normalizeAllowedPoints(candidate?.pointIds || []);
  if (!pointIds.length) return;

  for (const company of Array.isArray(companies) ? companies : []) {
    const companyId = normalizeText(company?.id);
    if (!companyId || (candidateId && companyId === candidateId)) continue;
    const companyPoints = normalizeAllowedPoints(company?.pointIds || []);
    const duplicatePoint = pointIds.find((pointId) => companyPoints.includes(pointId));
    if (!duplicatePoint) continue;
    const companyName = normalizeText(company.shortName || company.name) || 'другой компании';
    throw new ApiError(409, `Торговая точка ${pointName(duplicatePoint)} уже привязана к компании ${companyName}.`);
  }
}

function validateDevelopmentProposalRequest(input) {
  const title = normalizeLimitedText(input.title, 160, 'Тема предложения');
  if (!title) {
    throw new ApiError(400, 'Укажите тему предложения.');
  }
  const description = normalizeLimitedText(input.description, 4000, 'Описание предложения');
  if (!description) {
    throw new ApiError(400, 'Опишите предложение.');
  }
  return { title, description };
}

function validateTaskRequest(input, users) {
  const title = normalizeLimitedText(input.title, 160, 'Тема задачи');
  if (!title) {
    throw new ApiError(400, 'Укажите тему задачи.');
  }
  const assigneeId = normalizeText(input.assigneeId);
  const assignee = users.find((user) => user.id === assigneeId);
  if (!assignee) {
    throw new ApiError(400, 'Выберите сотрудника, которому поставлена задача.');
  }
  const priority = normalizeTaskPriority(input.priority || 'normal');
  const deadline = normalizeDateInput(input.deadline);
  if (!deadline) {
    throw new ApiError(400, 'Укажите дедлайн задачи.');
  }
  const description = normalizeLimitedText(input.description, 4000, 'Описание задачи');
  if (!description) {
    throw new ApiError(400, 'Опишите задачу.');
  }
  return { title, assigneeId, priority, deadline, description };
}

function validateRequestRequest(input) {
  const pointId = normalizeText(input.pointId);
  if (!pointId || !pointName(pointId)) {
    throw new ApiError(400, 'Выберите торговую точку.');
  }
  const urgency = normalizeRequestUrgency(input.urgency || 'normal');
  const type = normalizeRequestType(input.type || 'purchase');
  const title = normalizeLimitedText(input.title, 160, 'Тема заявки');
  if (!title) {
    throw new ApiError(400, 'Укажите тему заявки.');
  }
  const description = normalizeLimitedText(input.description, 4000, 'Описание заявки');
  if (!description) {
    throw new ApiError(400, 'Опишите заявку.');
  }
  return { pointId, urgency, type, title, description };
}

function validateRequestPatch(input) {
  return {
    status: normalizeRequestStatus(input.status || 'new'),
  };
}

function normalizeRequestUrgency(value) {
  const urgency = normalizeText(value) || 'normal';
  if (!REQUEST_PRIORITIES.some((item) => item.value === urgency)) {
    throw new ApiError(400, 'Выберите корректную срочность заявки.');
  }
  return urgency;
}

function requestUrgencyLabel(urgency) {
  return REQUEST_PRIORITIES.find((item) => item.value === urgency)?.label || urgency;
}

function normalizeRequestType(value) {
  const type = normalizeText(value) || 'purchase';
  if (!REQUEST_TYPES.some((item) => item.value === type)) {
    throw new ApiError(400, 'Выберите корректный тип заявки.');
  }
  return type;
}

function requestTypeLabel(type) {
  return REQUEST_TYPES.find((item) => item.value === type)?.label || type;
}

function normalizeRequestStatus(value) {
  const status = normalizeText(value) || 'new';
  if (!REQUEST_STATUSES.some((item) => item.value === status)) {
    throw new ApiError(400, 'Выберите корректный статус заявки.');
  }
  return status;
}

function requestStatusLabel(status) {
  return REQUEST_STATUSES.find((item) => item.value === status)?.label || status;
}

function normalizeTaskPriority(value) {
  const priority = normalizeText(value) || 'normal';
  if (!TASK_PRIORITIES.some((item) => item.value === priority)) {
    throw new ApiError(400, 'Выберите корректный приоритет задачи.');
  }
  return priority;
}

function taskPriorityLabel(priority) {
  return TASK_PRIORITIES.find((item) => item.value === priority)?.label || priority;
}

function validateDevelopmentReviewPatch(input, currentStatus = 'new') {
  const status = normalizeDevelopmentStatus(input.status || currentStatus);
  return {
    status,
    ownerComment: normalizeLimitedText(input.ownerComment, 2000, 'Комментарий владельца'),
    codexTask: normalizeLimitedText(input.codexTask, 6000, 'ТЗ для Codex'),
  };
}

function normalizeDevelopmentStatus(value) {
  const status = normalizeText(value) || 'new';
  if (!DEVELOPMENT_STATUSES.some((item) => item.value === status)) {
    throw new ApiError(400, 'Выберите корректный статус предложения.');
  }
  return status;
}

function developmentStatusLabel(status) {
  return DEVELOPMENT_STATUSES.find((item) => item.value === status)?.label || status;
}

function normalizeClaimStatus(value) {
  const status = normalizeText(value) || 'new';
  if (!CLAIM_STATUSES.some((item) => item.value === status)) {
    throw new ApiError(400, 'Выберите корректный статус претензии.');
  }
  return status;
}

function claimStatusLabel(status) {
  return CLAIM_STATUSES.find((item) => item.value === status)?.label || status;
}

function claimRequiresResolutionDate(status) {
  return CLAIM_RESOLUTION_STATUSES.has(status);
}

function claimResolutionDateLabel(status) {
  if (status === 'annulled') return 'Дата аннуляции';
  if (status === 'withheld') return 'Дата удержания';
  return 'Дата удержания/аннуляции';
}

function normalizeClaimResolutionDate(value, status) {
  if (!claimRequiresResolutionDate(status)) return '';
  const date = normalizeDateInput(value);
  if (!date) {
    throw new ApiError(400, claimResolutionDateRequiredMessage(status));
  }
  return date;
}

function claimResolutionDateRequiredMessage(status) {
  if (status === 'annulled') return 'Укажите дату аннуляции.';
  return 'Укажите дату удержания.';
}

function normalizeClaimCompany(value, companies) {
  const company = normalizeLimitedText(value, 160, 'Компания');
  if (!company) {
    throw new ApiError(400, 'Укажите компанию.');
  }

  const options = retailPointCompanyOptions(companies);
  if (!options.length) {
    throw new ApiError(400, 'Сначала добавьте компанию в разделе Компании.');
  }

  const selected = options.find((option) => {
    const normalized = company.toLowerCase();
    return normalizeText(option.value).toLowerCase() === normalized
      || normalizeText(option.label).toLowerCase() === normalized
      || normalizeText(option.shortName).toLowerCase() === normalized
      || normalizeText(option.name).toLowerCase() === normalized;
  });

  if (!selected) {
    throw new ApiError(400, 'Выберите компанию из справочника Компании.');
  }

  return selected.value;
}

function validateClaimRequest(input, users, companies = []) {
  const date = normalizeDateInput(input.date || input.claimDate);
  if (!date) {
    throw new ApiError(400, 'Укажите дату претензии.');
  }
  const amount = normalizeOptionalNumber(input.amount, 'Сумма претензии');
  if (!amount || Number(amount) <= 0) {
    throw new ApiError(400, 'Укажите сумму претензии больше 0.');
  }
  const pointId = validatePoint(input.pointId);
  const claimNumber = normalizeLimitedText(input.claimNumber, 120, 'Номер претензии');
  if (!claimNumber) {
    throw new ApiError(400, 'Укажите номер претензии.');
  }
  const status = normalizeClaimStatus(input.status || 'new');
  const resolutionDate = normalizeClaimResolutionDate(input.resolutionDate, status);
  const company = normalizeClaimCompany(input.company, companies);
  const guiltyEmployeeId = normalizeText(input.guiltyEmployeeId);
  const employee = users.find((user) => user.id === guiltyEmployeeId);
  if (!employee) {
    throw new ApiError(400, 'Выберите виновного сотрудника из справочника.');
  }

  return {
    date,
    amount,
    pointId,
    claimNumber,
    company,
    status,
    statusLabel: claimStatusLabel(status),
    resolutionDate,
    resolutionDateLabel: claimResolutionDateLabel(status),
    guiltyEmployeeId,
    guiltyEmployeeName: employee.fullName,
    comment: normalizeLimitedText(input.comment, 1000, 'Комментарий'),
  };
}

function validateExpenseRequest(input) {
  const pointId = validatePoint(input.pointId);
  const expenseDate = normalizeExpenseDate(input.expenseDate);
  const expenseType = normalizeExpenseType(input.expenseType, { required: true });
  const amount = normalizeOptionalNumber(input.amount, 'Сумма расхода');
  const paymentMethod = normalizeExpensePaymentMethod(input.paymentMethod);
  const comment = normalizeLimitedText(input.comment, 1000, 'Комментарий');

  if (!amount || Number(amount) <= 0) {
    throw new ApiError(400, 'Укажите сумму расхода больше 0.');
  }
  if (!input.receipt) {
    throw new ApiError(400, 'Приложите фотографию чека.');
  }

  return { pointId, expenseDate, expenseType, amount, paymentMethod, comment };
}

function normalizeExpenseDate(value) {
  if (!normalizeText(value)) {
    throw new ApiError(400, 'Укажите дату расхода.');
  }
  return normalizeDateInput(value);
}

function normalizeExpensePaymentMethod(value) {
  const method = normalizeText(value);
  if (!EXPENSE_PAYMENT_METHODS.some((item) => item.value === method)) {
    throw new ApiError(400, 'Выберите способ оплаты.');
  }
  return method;
}

function expensePaymentMethodLabel(value) {
  return EXPENSE_PAYMENT_METHODS.find((item) => item.value === value)?.label || value;
}

function normalizeExpenseType(value, options = {}) {
  const type = normalizeText(value);
  if (!type) {
    if (options.required) throw new ApiError(400, 'Выберите тип расхода.');
    return '';
  }
  if (!EXPENSE_TYPES.some((item) => item.value === type)) {
    throw new ApiError(400, 'Выберите тип расхода.');
  }
  return type;
}

function expenseTypeLabel(value) {
  const type = safeNormalizeExpenseType(value);
  return type ? EXPENSE_TYPES.find((item) => item.value === type)?.label || type : '';
}

function safeNormalizeExpenseType(value) {
  try {
    return normalizeExpenseType(value);
  } catch (error) {
    return '';
  }
}

function normalizeEmployeeDocumentType(value) {
  const documentType = normalizeText(value);
  const option = EMPLOYEE_DOCUMENT_TYPES.find((item) => item.value === documentType);
  if (!option) {
    throw new ApiError(400, 'Выберите тип документа сотрудника.');
  }
  return option;
}

function normalizeEmployeeDocumentUpload(input) {
  const dataUrl = normalizeText(input?.dataUrl);
  const fileName = safeFileName(input?.fileName || input?.name || 'document.pdf');
  const match = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new ApiError(400, 'Документ должен быть файлом JPEG или PDF.');
  }

  const mimeType = match[1].toLowerCase();
  const extension = employeeDocumentExtension(mimeType);
  if (!extension) {
    throw new ApiError(400, 'Поддерживаются документы в формате JPEG или PDF.');
  }

  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!buffer.length) {
    throw new ApiError(400, 'Файл документа пустой.');
  }
  if (buffer.length > MAX_RECEIPT_BYTES) {
    throw new ApiError(400, 'Файл документа слишком большой. Максимум 5 МБ.');
  }

  return {
    id: crypto.randomUUID(),
    fileName,
    mimeType,
    extension,
    size: buffer.length,
    buffer,
  };
}

function employeeDocumentExtension(mimeType) {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'jpg';
  if (mimeType === 'application/pdf') return 'pdf';
  return '';
}

function normalizeRetailPointDocumentUpload(input) {
  const dataUrl = normalizeText(input?.dataUrl);
  const fileName = safeFileName(input?.fileName || input?.name || 'document.pdf');
  const match = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new ApiError(400, 'Документ торговой точки должен быть изображением, PDF, Word или Excel.');
  }

  const mimeType = match[1].toLowerCase();
  const extension = retailPointDocumentExtension(mimeType, fileName, true);
  if (!extension) {
    throw new ApiError(400, 'Поддерживаются JPG, PNG, WebP, PDF, DOC, DOCX, XLS или XLSX.');
  }

  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!buffer.length) {
    throw new ApiError(400, 'Файл документа пустой.');
  }
  if (buffer.length > MAX_RETAIL_POINT_DOCUMENT_BYTES) {
    throw new ApiError(400, 'Файл документа слишком большой. Максимум 10 МБ.');
  }

  return {
    id: crypto.randomUUID(),
    fileName,
    mimeType: normalizedDevelopmentMimeType('application/octet-stream', extension),
    extension,
    size: buffer.length,
    buffer,
  };
}

function normalizeCompanyDocumentUpload(input) {
  const dataUrl = normalizeText(input?.dataUrl);
  const fileName = safeFileName(input?.fileName || input?.name || 'document.pdf');
  const match = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new ApiError(400, 'Документ компании должен быть изображением или PDF.');
  }

  const mimeType = match[1].toLowerCase();
  const extension = retailPointDocumentExtension(mimeType);
  if (!extension) {
    throw new ApiError(400, 'Поддерживаются документы в формате JPG, PNG, WebP или PDF.');
  }

  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!buffer.length) {
    throw new ApiError(400, 'Файл документа пустой.');
  }
  if (buffer.length > MAX_RECEIPT_BYTES) {
    throw new ApiError(400, 'Файл документа слишком большой. Максимум 5 МБ.');
  }

  return {
    id: crypto.randomUUID(),
    fileName,
    mimeType,
    extension,
    size: buffer.length,
    buffer,
  };
}

function normalizeDevelopmentAttachmentUpload(input) {
  const dataUrl = normalizeText(input?.dataUrl);
  const fileName = safeFileName(input?.fileName || input?.name || 'attachment.pdf');
  const match = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new ApiError(400, 'Файл предложения должен быть изображением, PDF, Word, Excel или TXT.');
  }

  const mimeType = match[1].toLowerCase();
  const extension = developmentAttachmentExtension(mimeType, fileName);
  if (!extension) {
    throw new ApiError(400, 'Поддерживаются JPG, PNG, WebP, PDF, DOC, DOCX, XLS, XLSX или TXT.');
  }

  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!buffer.length) {
    throw new ApiError(400, 'Файл предложения пустой.');
  }
  if (buffer.length > MAX_RECEIPT_BYTES) {
    throw new ApiError(400, 'Файл предложения слишком большой. Максимум 5 МБ.');
  }

  return {
    id: crypto.randomUUID(),
    fileName,
    mimeType: normalizedDevelopmentMimeType(mimeType, extension),
    extension,
    size: buffer.length,
    buffer,
  };
}

function retailPointDocumentExtension(mimeType, fileName = '', allowOffice = false) {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'jpg';
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'application/pdf') return 'pdf';
  if (allowOffice) {
    const extension = developmentAttachmentExtension(mimeType, fileName);
    if (['doc', 'docx', 'xls', 'xlsx'].includes(extension)
      && (mimeType === normalizedDevelopmentMimeType('application/octet-stream', extension)
        || mimeType === 'application/octet-stream'
        || (mimeType === 'application/zip' && ['docx', 'xlsx'].includes(extension)))) return extension;
  }
  return '';
}

function developmentAttachmentExtension(mimeType, fileName = '') {
  const extension = path.extname(fileName).toLowerCase().replace('.', '');
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'jpg';
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'application/pdf') return 'pdf';
  if (mimeType === 'text/plain') return 'txt';
  if (mimeType === 'application/msword') return 'doc';
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (mimeType === 'application/vnd.ms-excel') return 'xls';
  if (mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  if (['jpg', 'jpeg', 'png', 'webp', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'txt'].includes(extension)) {
    return extension === 'jpeg' ? 'jpg' : extension;
  }
  return '';
}

function normalizedDevelopmentMimeType(mimeType, extension) {
  if (mimeType && mimeType !== 'application/octet-stream') return mimeType;
  const byExtension = {
    jpg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    txt: 'text/plain',
  };
  return byExtension[extension] || mimeType || 'application/octet-stream';
}

function normalizeReceiptUpload(input) {
  const dataUrl = normalizeText(input?.dataUrl);
  const fileName = safeFileName(input?.fileName || input?.name || 'receipt.jpg');
  const match = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new ApiError(400, 'Фотография чека должна быть изображением.');
  }

  const mimeType = match[1].toLowerCase();
  const extension = receiptExtension(mimeType);
  if (!extension) {
    throw new ApiError(400, 'Поддерживаются чеки в формате JPG, PNG, WebP или PDF.');
  }

  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!buffer.length) {
    throw new ApiError(400, 'Файл чека пустой.');
  }
  if (buffer.length > MAX_RECEIPT_BYTES) {
    throw new ApiError(400, 'Файл чека слишком большой. Максимум 5 МБ после сжатия.');
  }

  return {
    id: crypto.randomUUID(),
    fileName,
    mimeType,
    extension,
    size: buffer.length,
    buffer,
  };
}

function receiptExtension(mimeType) {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'jpg';
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'application/pdf') return 'pdf';
  return '';
}

function safeFileName(value) {
  const name = path.basename(String(value || 'receipt.jpg')).replace(/[^\wа-яА-ЯёЁ ._-]+/g, '_').trim();
  return name.slice(0, 120) || 'receipt.jpg';
}

async function archiveReceiptToGoogleDrive(upload, expense) {
  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        sourceUnavailable: true,
        reason: 'Google Drive не настроен. Укажите GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON или GOOGLE_DRIVE_ACCESS_TOKEN.',
      };
    }

    const uploaded = await uploadReceiptToGoogleDrive(accessToken, upload, expense);
    return {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: uploaded.id || '',
      webViewLink: uploaded.webViewLink || '',
      publicAccess: uploaded.publicAccess || '',
      permissionId: uploaded.permissionId || '',
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      sourceUnavailable: true,
      reason: error.message || 'Google Drive недоступен.',
    };
  }
}

async function archiveEmployeeDocumentToGoogleDrive(upload, employee, documentType) {
  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        sourceUnavailable: true,
        reason: 'Google Drive не настроен.',
      };
    }

    const uploaded = await uploadEmployeeDocumentToGoogleDrive(accessToken, upload, employee, documentType);
    return {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: uploaded.id || '',
      webViewLink: uploaded.webViewLink || '',
      publicAccess: uploaded.publicAccess || '',
      permissionId: uploaded.permissionId || '',
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      sourceUnavailable: true,
      reason: error.message || 'Google Drive недоступен.',
    };
  }
}

async function archiveRetailPointDocumentToGoogleDrive(upload, retailPoint) {
  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        sourceUnavailable: true,
        reason: 'Google Drive не настроен.',
      };
    }

    const uploaded = await uploadRetailPointDocumentToGoogleDrive(accessToken, upload, retailPoint);
    return {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: uploaded.id || '',
      webViewLink: uploaded.webViewLink || '',
      publicAccess: uploaded.publicAccess || '',
      permissionId: uploaded.permissionId || '',
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      sourceUnavailable: true,
      reason: error.message || 'Google Drive недоступен.',
    };
  }
}

async function archiveCompanyDocumentToGoogleDrive(upload, company) {
  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        sourceUnavailable: true,
        reason: 'Google Drive не настроен.',
      };
    }

    const uploaded = await uploadCompanyDocumentToGoogleDrive(accessToken, upload, company);
    return {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: uploaded.id || '',
      webViewLink: uploaded.webViewLink || '',
      publicAccess: uploaded.publicAccess || '',
      permissionId: uploaded.permissionId || '',
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      sourceUnavailable: true,
      reason: error.message || 'Google Drive недоступен.',
    };
  }
}

async function archiveDevelopmentAttachmentToGoogleDrive(upload, proposal) {
  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        sourceUnavailable: true,
        reason: 'Google Drive не настроен.',
      };
    }

    const uploaded = await uploadDevelopmentAttachmentToGoogleDrive(accessToken, upload, proposal);
    return {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: uploaded.id || '',
      webViewLink: uploaded.webViewLink || '',
      publicAccess: uploaded.publicAccess || '',
      permissionId: uploaded.permissionId || '',
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      sourceUnavailable: true,
      reason: error.message || 'Google Drive недоступен.',
    };
  }
}

async function archiveRepairAttachmentToGoogleDrive(upload, repair) {
  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        sourceUnavailable: true,
        reason: 'Google Drive не настроен.',
      };
    }

    const uploaded = await uploadRepairAttachmentToGoogleDrive(accessToken, upload, repair);
    return {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: uploaded.id || '',
      webViewLink: uploaded.webViewLink || '',
      publicAccess: uploaded.publicAccess || '',
      permissionId: uploaded.permissionId || '',
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      sourceUnavailable: true,
      reason: error.message || 'Google Drive недоступен.',
    };
  }
}

async function archiveTaskAttachmentToGoogleDrive(upload, task) {
  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        sourceUnavailable: true,
        reason: 'Google Drive не настроен.',
      };
    }

    const uploaded = await uploadTaskAttachmentToGoogleDrive(accessToken, upload, task);
    return {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: uploaded.id || '',
      webViewLink: uploaded.webViewLink || '',
      publicAccess: uploaded.publicAccess || '',
      permissionId: uploaded.permissionId || '',
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      sourceUnavailable: true,
      reason: error.message || 'Google Drive недоступен.',
    };
  }
}

async function archiveRequestAttachmentToGoogleDrive(upload, request) {
  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        sourceUnavailable: true,
        reason: 'Google Drive не настроен.',
      };
    }

    const uploaded = await uploadRequestAttachmentToGoogleDrive(accessToken, upload, request);
    return {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: uploaded.id || '',
      webViewLink: uploaded.webViewLink || '',
      publicAccess: uploaded.publicAccess || '',
      permissionId: uploaded.permissionId || '',
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      sourceUnavailable: true,
      reason: error.message || 'Google Drive недоступен.',
    };
  }
}

async function archiveClaimAttachmentToGoogleDrive(upload, claim) {
  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        sourceUnavailable: true,
        reason: 'Google Drive не настроен.',
      };
    }

    const uploaded = await uploadClaimAttachmentToGoogleDrive(accessToken, upload, claim);
    return {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: uploaded.id || '',
      webViewLink: uploaded.webViewLink || '',
      publicAccess: uploaded.publicAccess || '',
      permissionId: uploaded.permissionId || '',
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      sourceUnavailable: true,
      reason: error.message || 'Google Drive недоступен.',
    };
  }
}

async function deleteArchivedReceiptFromGoogleDrive(googleDrive) {
  return deleteArchivedFileFromGoogleDrive(googleDrive, 'Чек не был загружен в Google Drive.');
}

async function deleteArchivedEmployeeDocumentFromGoogleDrive(googleDrive) {
  return deleteArchivedFileFromGoogleDrive(googleDrive, 'Документ не был загружен в Google Drive.');
}

async function deleteArchivedRetailPointDocumentFromGoogleDrive(googleDrive) {
  return deleteArchivedFileFromGoogleDrive(googleDrive, 'Документ торговой точки не был загружен в Google Drive.');
}

async function deleteArchivedCompanyDocumentFromGoogleDrive(googleDrive) {
  return deleteArchivedFileFromGoogleDrive(googleDrive, 'Документ компании не был загружен в Google Drive.');
}

async function deleteArchivedDevelopmentAttachmentFromGoogleDrive(googleDrive) {
  return deleteArchivedFileFromGoogleDrive(googleDrive, 'Файл предложения не был загружен в Google Drive.');
}

async function deleteDevelopmentAttachmentsFromGoogleDrive(attachments) {
  const results = [];
  for (const attachment of normalizeDevelopmentAttachments(attachments)) {
    const cleanup = await deleteArchivedDevelopmentAttachmentFromGoogleDrive(attachment.googleDrive);
    results.push({
      attachmentId: attachment.id,
      status: cleanup.status,
      fileId: cleanup.fileId || attachment.googleDrive?.fileId || '',
      reason: cleanup.reason || '',
    });
  }
  return results;
}

async function deleteArchivedRequestAttachmentFromGoogleDrive(googleDrive) {
  return deleteArchivedFileFromGoogleDrive(googleDrive, 'Файл заявки не был загружен в Google Drive.');
}

async function deleteRepairAttachmentsFromGoogleDrive(attachments) {
  const results = [];
  for (const attachment of normalizeRepairAttachments(attachments)) {
    const cleanup = await deleteArchivedFileFromGoogleDrive(attachment.googleDrive, 'Файл заявки не был загружен в Google Drive.');
    results.push({ attachmentId: attachment.id, status: cleanup.status,
      fileId: cleanup.fileId || attachment.googleDrive?.fileId || '', reason: cleanup.reason || '' });
  }
  return results;
}

async function deleteRequestAttachmentsFromGoogleDrive(attachments) {
  const results = [];
  for (const attachment of normalizeRequestAttachments(attachments)) {
    const cleanup = await deleteArchivedRequestAttachmentFromGoogleDrive(attachment.googleDrive);
    results.push({
      attachmentId: attachment.id,
      status: cleanup.status,
      fileId: cleanup.fileId || attachment.googleDrive?.fileId || '',
      reason: cleanup.reason || '',
    });
  }
  return results;
}

async function deleteArchivedClaimAttachmentFromGoogleDrive(googleDrive) {
  return deleteArchivedFileFromGoogleDrive(googleDrive, 'Файл претензии не был загружен в Google Drive.');
}

async function deleteClaimAttachmentsFromGoogleDrive(attachments) {
  const results = [];
  for (const attachment of normalizeClaimAttachments(attachments)) {
    const cleanup = await deleteArchivedClaimAttachmentFromGoogleDrive(attachment.googleDrive);
    results.push({
      attachmentId: attachment.id,
      status: cleanup.status,
      fileId: cleanup.fileId || attachment.googleDrive?.fileId || '',
      reason: cleanup.reason || '',
    });
  }
  return results;
}

async function deleteArchivedFileFromGoogleDrive(googleDrive, skippedReason) {
  const fileId = normalizeText(googleDrive?.fileId);
  if (googleDrive?.status !== 'uploaded' || !fileId) {
    return {
      status: 'skipped',
      reason: skippedReason,
    };
  }

  try {
    const accessToken = await getGoogleDriveAccessToken();
    if (!accessToken) {
      return {
        status: 'unavailable',
        reason: 'Google Drive не настроен.',
      };
    }
    await deleteGoogleDriveFile(accessToken, fileId);
    return {
      status: 'deleted',
      fileId,
      reason: '',
    };
  } catch (error) {
    return {
      status: 'failed',
      fileId,
      reason: error.message || 'Google Drive не удалил файл.',
    };
  }
}

async function runGoogleDriveHealthCheck() {
  const checkedAt = new Date().toISOString();
  const pdf = Buffer.from('%PDF-1.4\n% CRMZona Google Drive healthcheck\n%%EOF\n', 'utf8');
  const upload = normalizeReceiptUpload({
    fileName: 'drive-health.pdf',
    mimeType: 'application/pdf',
    size: pdf.length,
    dataUrl: `data:application/pdf;base64,${pdf.toString('base64')}`,
  });
  const expense = {
    pointId: POINTS[0].id,
    expenseDate: checkedAt.slice(0, 10),
    createdByName: 'CRMZona Health',
    createdAt: checkedAt,
  };
  upload.archiveName = archiveReceiptName(upload, expense);

  const uploadResult = await archiveReceiptToGoogleDrive(upload, expense);
  const result = {
    ok: uploadResult.status === 'uploaded',
    checkedAt,
    config: googleDrivePublicConfig(),
    auth: googleDriveAuthPublicState(),
    upload: uploadResult,
    cleanup: null,
  };

  if (uploadResult.status !== 'uploaded' || !uploadResult.fileId) {
    return result;
  }

  try {
    const accessToken = await getGoogleDriveAccessToken();
    await deleteGoogleDriveFile(accessToken, uploadResult.fileId);
    result.cleanup = { status: 'deleted' };
  } catch (error) {
    result.cleanup = {
      status: 'failed',
      reason: error.message || 'Google Drive не удалил тестовый файл.',
    };
  }

  return result;
}

function googleDrivePublicConfig() {
  return {
    hasServiceAccountJson: Boolean(normalizeText(process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_SERVICE_ACCOUNT_JSON)),
    hasServiceAccountBase64: Boolean(normalizeText(process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_BASE64 || process.env.GOOGLE_SERVICE_ACCOUNT_BASE64)),
    hasAccessToken: Boolean(normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN)),
    hasOAuthRefresh: googleOAuthConfigured(),
    hasParentFolderId: Boolean(normalizeText(process.env.GOOGLE_DRIVE_FOLDER_ID)),
    hasExpensesFolderId: Boolean(normalizeText(process.env.GOOGLE_DRIVE_EXPENSES_FOLDER_ID)),
    hasCompanyDocumentsFolderId: Boolean(normalizeText(process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_ID)),
    hasDevelopmentFolderId: Boolean(normalizeText(process.env.GOOGLE_DRIVE_DEVELOPMENT_FOLDER_ID)),
    hasRepairsFolderId: Boolean(normalizeText(process.env.GOOGLE_DRIVE_REPAIRS_FOLDER_ID)),
    hasTasksFolderId: Boolean(normalizeText(process.env.GOOGLE_DRIVE_TASKS_FOLDER_ID)),
    hasRequestsFolderId: Boolean(normalizeText(process.env.GOOGLE_DRIVE_REQUESTS_FOLDER_ID)),
    hasClaimsFolderId: Boolean(normalizeText(process.env.GOOGLE_DRIVE_CLAIMS_FOLDER_ID)),
    folderName: normalizeText(process.env.GOOGLE_DRIVE_EXPENSES_FOLDER_NAME) || 'Хозрасходы',
  };
}

let googleDriveAuthState = {
  source: 'unknown',
  oauthError: '',
};

function setGoogleDriveAuthState(source, oauthError = '') {
  googleDriveAuthState = {
    source,
    oauthError: oauthError ? String(oauthError).slice(0, 240) : '',
  };
}

function googleDriveAuthPublicState() {
  return { ...googleDriveAuthState };
}

async function getGoogleDriveAccessToken() {
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  if (directToken) {
    setGoogleDriveAuthState('access_token');
    return directToken;
  }

  let oauthError = null;
  if (googleOAuthConfigured()) {
    try {
      const token = await googleOAuthAccessToken();
      setGoogleDriveAuthState('oauth');
      return token;
    } catch (error) {
      oauthError = error;
    }
  }

  const account = googleServiceAccount();
  if (!account) {
    if (oauthError) {
      setGoogleDriveAuthState('oauth_failed', oauthError.message || 'OAuth failed');
      throw oauthError;
    }
    setGoogleDriveAuthState('none');
    return '';
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' });
  const claims = base64UrlJson({
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/drive',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  });
  const unsigned = `${header}.${claims}`;
  const privateKey = String(account.private_key || '').replace(/\\n/g, '\n');
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(privateKey, 'base64url');
  const assertion = `${unsigned}.${signature}`;

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    setGoogleDriveAuthState('service_account_failed', oauthError?.message || '');
    throw new Error(`Google OAuth недоступен: ${payload.error_description || payload.error || response.status}`);
  }
  setGoogleDriveAuthState('service_account', oauthError?.message || '');
  return payload.access_token;
}

function googleOAuthConfigured() {
  return Boolean(
    normalizeText(process.env.GOOGLE_DRIVE_CLIENT_ID)
    && normalizeText(process.env.GOOGLE_DRIVE_CLIENT_SECRET)
    && normalizeText(process.env.GOOGLE_DRIVE_REFRESH_TOKEN),
  );
}

async function googleOAuthAccessToken() {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: normalizeText(process.env.GOOGLE_DRIVE_CLIENT_ID),
      client_secret: normalizeText(process.env.GOOGLE_DRIVE_CLIENT_SECRET),
      refresh_token: normalizeText(process.env.GOOGLE_DRIVE_REFRESH_TOKEN),
      grant_type: 'refresh_token',
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new Error(`Google OAuth refresh недоступен: ${payload.error_description || payload.error || response.status}`);
  }
  return payload.access_token;
}

async function deleteGoogleDriveFile(accessToken, fileId) {
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok && response.status !== 404) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(`Google Drive не удалил файл: ${payload.error?.message || response.status}`);
  }
}

function googleServiceAccount() {
  const json = process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
  const base64 = process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_BASE64 || process.env.GOOGLE_SERVICE_ACCOUNT_BASE64 || '';
  if (base64) {
    const normalizedBase64 = normalizeServiceAccountBase64(base64);
    try {
      const account = JSON.parse(Buffer.from(normalizedBase64, 'base64').toString('utf8'));
      if (!account.client_email || !account.private_key) {
        throw new Error('missing fields');
      }
      return account;
    } catch {
      if (!json) {
        throw new Error('GOOGLE_DRIVE_SERVICE_ACCOUNT_BASE64 заполнен некорректно.');
      }
    }
  }
  const raw = json || (base64 ? Buffer.from(normalizeServiceAccountBase64(base64), 'base64').toString('utf8') : '');
  if (!raw) return null;
  try {
    const account = JSON.parse(raw);
    if (!account.client_email || !account.private_key) {
      throw new Error('missing fields');
    }
    return account;
  } catch {
    throw new Error('GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON заполнен некорректно.');
  }
}

function normalizeServiceAccountBase64(value) {
  let normalized = String(value || '').replace(/^\uFEFF/, '').trim();
  const assignmentMatch = normalized.match(/^(?:export\s+)?[A-Z0-9_]+\s*=\s*(.+)$/s);
  if (assignmentMatch) {
    normalized = assignmentMatch[1].trim();
  }
  normalized = normalized.replace(/^['"]|['"]$/g, '');
  return normalized.replace(/\s+/g, '');
}

function normalizeDriveFolderId(value) {
  let normalized = normalizeText(value).replace(/^\uFEFF/, '').trim();
  const assignmentMatch = normalized.match(/^(?:export\s+)?[A-Z0-9_]+\s*=\s*(.+)$/s);
  if (assignmentMatch) {
    normalized = assignmentMatch[1].trim();
  }
  normalized = normalized.replace(/^['"]|['"]$/g, '').trim();
  const folderMatch = normalized.match(/\/folders\/([A-Za-z0-9_-]+)/);
  if (folderMatch) {
    return folderMatch[1];
  }
  const idParamMatch = normalized.match(/[?&]id=([A-Za-z0-9_-]+)/);
  if (idParamMatch) {
    return idParamMatch[1];
  }
  return normalized;
}

function base64UrlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function uploadReceiptToGoogleDrive(accessToken, upload, expense) {
  const boundary = `crmzona-${crypto.randomBytes(8).toString('hex')}`;
  const folderId = await googleDriveExpensesFolderId(accessToken);
  const metadata = {
    name: upload.archiveName || archiveReceiptName(upload, expense),
    mimeType: upload.mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${upload.mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([head, upload.buffer, tail]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Drive не принял чек: ${payload.error?.message || response.status}`);
  }
  const permission = await shareGoogleDriveFileWithLink(accessToken, payload.id, 'чек');
  return { ...payload, publicAccess: 'anyone_with_link', permissionId: permission.id || '' };
}

async function uploadEmployeeDocumentToGoogleDrive(accessToken, upload, employee, documentType) {
  const boundary = `crmzona-${crypto.randomBytes(8).toString('hex')}`;
  const folderId = await googleDriveEmployeeFolderId(accessToken, employee);
  const metadata = {
    name: upload.archiveName || employeeDocumentArchiveName(upload, employee, documentType),
    mimeType: upload.mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${upload.mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([head, upload.buffer, tail]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Drive не принял документ: ${payload.error?.message || response.status}`);
  }
  const permission = await shareGoogleDriveFileWithLink(accessToken, payload.id, 'документ');
  return { ...payload, publicAccess: 'anyone_with_link', permissionId: permission.id || '' };
}

async function uploadRetailPointDocumentToGoogleDrive(accessToken, upload, retailPoint) {
  const boundary = `crmzona-${crypto.randomBytes(8).toString('hex')}`;
  const folderId = await googleDriveRetailPointFolderId(accessToken, retailPoint);
  const metadata = {
    name: upload.archiveName || retailPointDocumentArchiveName(upload),
    mimeType: upload.mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${upload.mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([head, upload.buffer, tail]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Drive не принял документ торговой точки: ${payload.error?.message || response.status}`);
  }
  const permission = await shareGoogleDriveFileWithLink(accessToken, payload.id, 'документ торговой точки');
  return { ...payload, publicAccess: 'anyone_with_link', permissionId: permission.id || '' };
}

async function uploadCompanyDocumentToGoogleDrive(accessToken, upload, company) {
  const boundary = `crmzona-${crypto.randomBytes(8).toString('hex')}`;
  const folderId = await googleDriveCompanyFolderId(accessToken, company);
  const metadata = {
    name: upload.archiveName || companyDocumentArchiveName(upload),
    mimeType: upload.mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${upload.mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([head, upload.buffer, tail]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Drive не принял документ компании: ${payload.error?.message || response.status}`);
  }
  const permission = await shareGoogleDriveFileWithLink(accessToken, payload.id, 'документ компании');
  return { ...payload, publicAccess: 'anyone_with_link', permissionId: permission.id || '' };
}

async function uploadDevelopmentAttachmentToGoogleDrive(accessToken, upload, proposal) {
  const boundary = `crmzona-${crypto.randomBytes(8).toString('hex')}`;
  const folderId = await googleDriveDevelopmentProposalFolderId(accessToken, proposal);
  const metadata = {
    name: upload.archiveName || developmentAttachmentArchiveName(upload),
    mimeType: upload.mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${upload.mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([head, upload.buffer, tail]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Drive не принял файл предложения: ${payload.error?.message || response.status}`);
  }
  const permission = await shareGoogleDriveFileWithLink(accessToken, payload.id, 'файл предложения');
  return { ...payload, publicAccess: 'anyone_with_link', permissionId: permission.id || '' };
}

async function uploadRepairAttachmentToGoogleDrive(accessToken, upload, repair) {
  const boundary = `crmzona-${crypto.randomBytes(8).toString('hex')}`;
  const folderId = await googleDriveRepairFolderId(accessToken, repair);
  const metadata = {
    name: upload.archiveName || repairAttachmentArchiveName(upload),
    mimeType: upload.mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${upload.mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([head, upload.buffer, tail]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Drive не принял файл заявки на ремонт: ${payload.error?.message || response.status}`);
  }
  const permission = await shareGoogleDriveFileWithLink(accessToken, payload.id, 'файл заявки на ремонт');
  return { ...payload, publicAccess: 'anyone_with_link', permissionId: permission.id || '' };
}

async function uploadTaskAttachmentToGoogleDrive(accessToken, upload, task) {
  const boundary = `crmzona-${crypto.randomBytes(8).toString('hex')}`;
  const folderId = await googleDriveTaskFolderId(accessToken, task);
  const metadata = {
    name: upload.archiveName || taskAttachmentArchiveName(upload),
    mimeType: upload.mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${upload.mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([head, upload.buffer, tail]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Drive не принял файл задачи: ${payload.error?.message || response.status}`);
  }
  const permission = await shareGoogleDriveFileWithLink(accessToken, payload.id, 'файл задачи');
  return { ...payload, publicAccess: 'anyone_with_link', permissionId: permission.id || '' };
}

async function uploadRequestAttachmentToGoogleDrive(accessToken, upload, request) {
  const boundary = `crmzona-${crypto.randomBytes(8).toString('hex')}`;
  const folderId = await googleDriveRequestFolderId(accessToken, request);
  const metadata = {
    name: upload.archiveName || requestAttachmentArchiveName(upload),
    mimeType: upload.mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${upload.mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([head, upload.buffer, tail]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Drive не принял файл заявки: ${payload.error?.message || response.status}`);
  }
  const permission = await shareGoogleDriveFileWithLink(accessToken, payload.id, 'файл заявки');
  return { ...payload, publicAccess: 'anyone_with_link', permissionId: permission.id || '' };
}

async function uploadClaimAttachmentToGoogleDrive(accessToken, upload, claim) {
  const boundary = `crmzona-${crypto.randomBytes(8).toString('hex')}`;
  const folderId = await googleDriveClaimFolderId(accessToken, claim);
  const metadata = {
    name: upload.archiveName || claimAttachmentArchiveName(upload),
    mimeType: upload.mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${upload.mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: Buffer.concat([head, upload.buffer, tail]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Drive не принял файл претензии: ${payload.error?.message || response.status}`);
  }
  const permission = await shareGoogleDriveFileWithLink(accessToken, payload.id, 'файл претензии');
  return { ...payload, publicAccess: 'anyone_with_link', permissionId: permission.id || '' };
}

async function shareGoogleDriveFileWithLink(accessToken, fileId, label) {
  if (!fileId) {
    throw new Error(`Google Drive не вернул id файла: ${label}.`);
  }
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true&fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      role: 'reader',
      type: 'anyone',
      allowFileDiscovery: false,
    }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(`Google Drive не открыл доступ по ссылке: ${payload.error?.message || response.status}`);
  }
  return response.json().catch(() => ({}));
}

async function googleDriveExpensesFolderId(accessToken) {
  const explicitFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_EXPENSES_FOLDER_ID);
  if (explicitFolderId) return explicitFolderId;

  const parentFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  const usingServiceAccount = !directToken && !googleOAuthConfigured() && Boolean(googleServiceAccount());
  if (usingServiceAccount && !parentFolderId) {
    throw new Error(
      'Для архива чеков через сервисный аккаунт укажите GOOGLE_DRIVE_FOLDER_ID или GOOGLE_DRIVE_EXPENSES_FOLDER_ID '
      + 'папки на Shared Drive. Обычная папка сервисного аккаунта не подходит: у сервисных аккаунтов нет квоты Google Drive.',
    );
  }

  const folderName = normalizeText(process.env.GOOGLE_DRIVE_EXPENSES_FOLDER_NAME) || 'Хозрасходы';
  return ensureGoogleDriveFolder(accessToken, folderName, parentFolderId);
}

async function googleDriveEmployeeDocumentsFolderId(accessToken) {
  const explicitFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_EMPLOYEE_DOCUMENTS_FOLDER_ID);
  if (explicitFolderId) return explicitFolderId;

  const parentFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  const usingServiceAccount = !directToken && !googleOAuthConfigured() && Boolean(googleServiceAccount());
  if (usingServiceAccount && !parentFolderId) {
    throw new Error(
      'Для архива документов сотрудников через сервисный аккаунт укажите GOOGLE_DRIVE_FOLDER_ID '
      + 'или GOOGLE_DRIVE_EMPLOYEE_DOCUMENTS_FOLDER_ID папки на Shared Drive.',
    );
  }

  const folderName = normalizeText(process.env.GOOGLE_DRIVE_EMPLOYEE_DOCUMENTS_FOLDER_NAME) || 'Документы сотрудников';
  return ensureGoogleDriveFolder(accessToken, folderName, parentFolderId);
}

async function googleDriveEmployeeFolderId(accessToken, employee) {
  const rootFolderId = await googleDriveEmployeeDocumentsFolderId(accessToken);
  const folderName = safeDriveFolderName(employee.fullName || employee.email || employee.id);
  return ensureGoogleDriveFolder(accessToken, folderName, rootFolderId);
}

async function googleDriveRetailPointDocumentsFolderId(accessToken) {
  const explicitFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_ID);
  if (explicitFolderId) return explicitFolderId;

  const parentFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  const usingServiceAccount = !directToken && !googleOAuthConfigured() && Boolean(googleServiceAccount());
  if (usingServiceAccount && !parentFolderId) {
    throw new Error(
      'Для архива документов торговых точек через сервисный аккаунт укажите GOOGLE_DRIVE_FOLDER_ID '
      + 'или GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_ID папки на Shared Drive.',
    );
  }

  const folderName = normalizeText(process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_NAME) || 'Документы по Торговым точкам';
  return ensureGoogleDriveFolder(accessToken, folderName, parentFolderId);
}

async function googleDriveRetailPointFolderId(accessToken, retailPoint) {
  const rootFolderId = await googleDriveRetailPointDocumentsFolderId(accessToken);
  const folderName = safeDriveFolderName(retailPoint.name || retailPoint.id);
  return ensureGoogleDriveFolder(accessToken, folderName, rootFolderId);
}

async function googleDriveCompanyDocumentsFolderId(accessToken) {
  const explicitFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_ID);
  if (explicitFolderId) return explicitFolderId;

  const parentFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  const usingServiceAccount = !directToken && !googleOAuthConfigured() && Boolean(googleServiceAccount());
  if (usingServiceAccount && !parentFolderId) {
    throw new Error(
      'Для архива документов компаний через сервисный аккаунт укажите GOOGLE_DRIVE_FOLDER_ID '
      + 'или GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_ID папки на Shared Drive.',
    );
  }

  const folderName = normalizeText(process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_NAME) || 'Документы по компаниям';
  return ensureGoogleDriveFolder(accessToken, folderName, parentFolderId);
}

async function googleDriveCompanyFolderId(accessToken, company) {
  const rootFolderId = await googleDriveCompanyDocumentsFolderId(accessToken);
  const folderName = safeDriveFolderName(company.shortName || company.name || company.id);
  return ensureGoogleDriveFolder(accessToken, folderName, rootFolderId);
}

async function googleDriveDevelopmentDocumentsFolderId(accessToken) {
  const explicitFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_DEVELOPMENT_FOLDER_ID);
  if (explicitFolderId) return explicitFolderId;

  const parentFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  const usingServiceAccount = !directToken && !googleOAuthConfigured() && Boolean(googleServiceAccount());
  if (usingServiceAccount && !parentFolderId) {
    throw new Error(
      'Для архива файлов раздела Разработка через сервисный аккаунт укажите GOOGLE_DRIVE_FOLDER_ID '
      + 'или GOOGLE_DRIVE_DEVELOPMENT_FOLDER_ID папки на Shared Drive.',
    );
  }

  const folderName = normalizeText(process.env.GOOGLE_DRIVE_DEVELOPMENT_FOLDER_NAME) || 'Разработка';
  return ensureGoogleDriveFolder(accessToken, folderName, parentFolderId);
}

async function googleDriveDevelopmentProposalFolderId(accessToken, proposal) {
  const rootFolderId = await googleDriveDevelopmentDocumentsFolderId(accessToken);
  const date = String(proposal.createdAt || new Date().toISOString()).slice(0, 10);
  const title = normalizeArchiveNamePart(proposal.title || proposal.id);
  const suffix = String(proposal.id || '').split('-')[0] || 'proposal';
  return ensureGoogleDriveFolder(accessToken, safeDriveFolderName(`${date}-${title}-${suffix}`), rootFolderId);
}

async function googleDriveRepairDocumentsFolderId(accessToken) {
  const explicitFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_REPAIRS_FOLDER_ID);
  if (explicitFolderId) return explicitFolderId;

  const parentFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  const usingServiceAccount = !directToken && !googleOAuthConfigured() && Boolean(googleServiceAccount());
  if (usingServiceAccount && !parentFolderId) {
    throw new Error(
      'Для архива файлов заявок на ремонт через сервисный аккаунт укажите GOOGLE_DRIVE_FOLDER_ID '
      + 'или GOOGLE_DRIVE_REPAIRS_FOLDER_ID папки на Shared Drive.',
    );
  }

  const folderName = normalizeText(process.env.GOOGLE_DRIVE_REPAIRS_FOLDER_NAME) || 'Заявки на ремонт';
  return ensureGoogleDriveFolder(accessToken, folderName, parentFolderId);
}

async function googleDriveRepairFolderId(accessToken, repair) {
  const rootFolderId = await googleDriveRepairDocumentsFolderId(accessToken);
  const date = String(repair.createdAt || new Date().toISOString()).slice(0, 10);
  const point = normalizeArchiveNamePart(pointName(repair.pointId) || repair.pointId);
  const title = normalizeArchiveNamePart(repair.title || repair.id);
  const suffix = String(repair.id || '').split('-')[0] || 'repair';
  return ensureGoogleDriveFolder(accessToken, safeDriveFolderName(`${date}-${point}-${title}-${suffix}`), rootFolderId);
}

async function googleDriveTaskDocumentsFolderId(accessToken) {
  const explicitFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_TASKS_FOLDER_ID);
  if (explicitFolderId) return explicitFolderId;

  const parentFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  const usingServiceAccount = !directToken && !googleOAuthConfigured() && Boolean(googleServiceAccount());
  if (usingServiceAccount && !parentFolderId) {
    throw new Error(
      'Для архива файлов задач через сервисный аккаунт укажите GOOGLE_DRIVE_FOLDER_ID '
      + 'или GOOGLE_DRIVE_TASKS_FOLDER_ID папки на Shared Drive.',
    );
  }

  const folderName = normalizeText(process.env.GOOGLE_DRIVE_TASKS_FOLDER_NAME) || 'Задачи';
  return ensureGoogleDriveFolder(accessToken, folderName, parentFolderId);
}

async function googleDriveTaskFolderId(accessToken, task) {
  const rootFolderId = await googleDriveTaskDocumentsFolderId(accessToken);
  const date = String(task.createdAt || new Date().toISOString()).slice(0, 10);
  const title = normalizeArchiveNamePart(task.title || task.id);
  const suffix = String(task.id || '').split('-')[0] || 'task';
  return ensureGoogleDriveFolder(accessToken, safeDriveFolderName(`${date}-${title}-${suffix}`), rootFolderId);
}

async function googleDriveRequestDocumentsFolderId(accessToken) {
  const explicitFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_REQUESTS_FOLDER_ID);
  if (explicitFolderId) return explicitFolderId;

  const parentFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  const usingServiceAccount = !directToken && !googleOAuthConfigured() && Boolean(googleServiceAccount());
  if (usingServiceAccount && !parentFolderId) {
    throw new Error(
      'Для архива файлов заявок через сервисный аккаунт укажите GOOGLE_DRIVE_FOLDER_ID '
      + 'или GOOGLE_DRIVE_REQUESTS_FOLDER_ID папки на Shared Drive.',
    );
  }

  const folderName = normalizeText(process.env.GOOGLE_DRIVE_REQUESTS_FOLDER_NAME) || 'Заявки';
  return ensureGoogleDriveFolder(accessToken, folderName, parentFolderId);
}

async function googleDriveRequestFolderId(accessToken, request) {
  const rootFolderId = await googleDriveRequestDocumentsFolderId(accessToken);
  const date = String(request.createdAt || request.date || new Date().toISOString()).slice(0, 10);
  const number = request.number ? `N${request.number}` : 'N';
  const point = normalizeArchiveNamePart(pointName(request.pointId) || request.pointId);
  const title = normalizeArchiveNamePart(request.title || request.id);
  const suffix = String(request.id || '').split('-')[0] || 'request';
  return ensureGoogleDriveFolder(accessToken, safeDriveFolderName(`${date}-${number}-${point}-${title}-${suffix}`), rootFolderId);
}

async function googleDriveClaimDocumentsFolderId(accessToken) {
  const explicitFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_CLAIMS_FOLDER_ID);
  if (explicitFolderId) return explicitFolderId;

  const parentFolderId = normalizeDriveFolderId(process.env.GOOGLE_DRIVE_FOLDER_ID);
  const directToken = normalizeText(process.env.GOOGLE_DRIVE_ACCESS_TOKEN);
  const usingServiceAccount = !directToken && !googleOAuthConfigured() && Boolean(googleServiceAccount());
  if (usingServiceAccount && !parentFolderId) {
    throw new Error(
      'Для архива файлов претензий через сервисный аккаунт укажите GOOGLE_DRIVE_FOLDER_ID '
      + 'или GOOGLE_DRIVE_CLAIMS_FOLDER_ID папки на Shared Drive.',
    );
  }

  const folderName = normalizeText(process.env.GOOGLE_DRIVE_CLAIMS_FOLDER_NAME) || 'Претензии';
  return ensureGoogleDriveFolder(accessToken, folderName, parentFolderId);
}

async function googleDriveClaimFolderId(accessToken, claim) {
  const rootFolderId = await googleDriveClaimDocumentsFolderId(accessToken);
  const date = String(claim.date || claim.createdAt || new Date().toISOString()).slice(0, 10);
  const point = normalizeArchiveNamePart(pointName(claim.pointId) || claim.pointId);
  const number = normalizeArchiveNamePart(claim.claimNumber || claim.id);
  const suffix = String(claim.id || '').split('-')[0] || 'claim';
  return ensureGoogleDriveFolder(accessToken, safeDriveFolderName(`${date}-${point}-${number}-${suffix}`), rootFolderId);
}

async function ensureGoogleDriveFolder(accessToken, name, parentFolderId = '') {
  const queryParts = [
    "mimeType='application/vnd.google-apps.folder'",
    `name='${escapeDriveQueryValue(name)}'`,
    'trashed=false',
  ];
  if (parentFolderId) {
    queryParts.push(`'${escapeDriveQueryValue(parentFolderId)}' in parents`);
  }

  const listUrl = new URL('https://www.googleapis.com/drive/v3/files');
  listUrl.searchParams.set('q', queryParts.join(' and '));
  listUrl.searchParams.set('fields', 'files(id,name)');
  listUrl.searchParams.set('pageSize', '1');
  listUrl.searchParams.set('includeItemsFromAllDrives', 'true');
  listUrl.searchParams.set('supportsAllDrives', 'true');

  const existingResponse = await fetch(listUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const existingPayload = await existingResponse.json().catch(() => ({}));
  if (!existingResponse.ok) {
    throw new Error(`Google Drive не смог найти папку ${name}: ${existingPayload.error?.message || existingResponse.status}`);
  }
  if (existingPayload.files?.[0]?.id) {
    return existingPayload.files[0].id;
  }

  const createResponse = await fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({
      name,
      mimeType: 'application/vnd.google-apps.folder',
      ...(parentFolderId ? { parents: [parentFolderId] } : {}),
    }),
  });
  const createPayload = await createResponse.json().catch(() => ({}));
  if (!createResponse.ok || !createPayload.id) {
    throw new Error(`Google Drive не смог создать папку ${name}: ${createPayload.error?.message || createResponse.status}`);
  }
  return createPayload.id;
}

function escapeDriveQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function archiveReceiptName(upload, expense) {
  const date = expense.expenseDate || String(expense.createdAt || new Date().toISOString()).slice(0, 10);
  const user = normalizeArchiveNamePart(expense.createdByName || 'Пользователь');
  const point = normalizeArchiveNamePart(pointName(expense.pointId));
  const unique = upload.id.split('-')[0] || upload.id.slice(0, 8);
  return safeFileName(`${date}-${user}-${point}-${unique}.${upload.extension}`);
}

function normalizeArchiveNamePart(value) {
  return normalizeText(value).replace(/[^\wа-яА-ЯёЁ-]+/g, '_') || 'Без_названия';
}

function employeeDocumentArchiveName(upload, employee, documentType) {
  const date = new Date().toISOString().slice(0, 10);
  const type = normalizeArchiveNamePart(documentType.label || documentType.value);
  const unique = upload.id.split('-')[0] || upload.id.slice(0, 8);
  return safeFileName(`${date}-${type}-${unique}.${upload.extension}`);
}

function retailPointDocumentArchiveName(upload) {
  const date = new Date().toISOString().slice(0, 10);
  const base = normalizeArchiveNamePart(path.parse(upload.fileName || 'document').name);
  const unique = upload.id.split('-')[0] || upload.id.slice(0, 8);
  return safeFileName(`${date}-${base}-${unique}.${upload.extension}`);
}

function companyDocumentArchiveName(upload) {
  const date = new Date().toISOString().slice(0, 10);
  const base = normalizeArchiveNamePart(path.parse(upload.fileName || 'document').name);
  const unique = upload.id.split('-')[0] || upload.id.slice(0, 8);
  return safeFileName(`${date}-${base}-${unique}.${upload.extension}`);
}

function developmentAttachmentArchiveName(upload) {
  const date = new Date().toISOString().slice(0, 10);
  const base = normalizeArchiveNamePart(path.parse(upload.fileName || 'attachment').name);
  const unique = upload.id.split('-')[0] || upload.id.slice(0, 8);
  return safeFileName(`${date}-${base}-${unique}.${upload.extension}`);
}

function repairAttachmentArchiveName(upload) {
  const date = new Date().toISOString().slice(0, 10);
  const base = normalizeArchiveNamePart(path.parse(upload.fileName || 'repair').name);
  const unique = upload.id.split('-')[0] || upload.id.slice(0, 8);
  return safeFileName(`${date}-${base}-${unique}.${upload.extension}`);
}

function taskAttachmentArchiveName(upload) {
  const date = new Date().toISOString().slice(0, 10);
  const base = normalizeArchiveNamePart(path.parse(upload.fileName || 'task').name);
  const unique = upload.id.split('-')[0] || upload.id.slice(0, 8);
  return safeFileName(`${date}-${base}-${unique}.${upload.extension}`);
}

function requestAttachmentArchiveName(upload) {
  const date = new Date().toISOString().slice(0, 10);
  const base = normalizeArchiveNamePart(path.parse(upload.fileName || 'request').name);
  const unique = upload.id.split('-')[0] || upload.id.slice(0, 8);
  return safeFileName(`${date}-${base}-${unique}.${upload.extension}`);
}

function claimAttachmentArchiveName(upload) {
  const date = new Date().toISOString().slice(0, 10);
  const base = normalizeArchiveNamePart(path.parse(upload.fileName || 'claim').name);
  const unique = upload.id.split('-')[0] || upload.id.slice(0, 8);
  return safeFileName(`${date}-${base}-${unique}.${upload.extension}`);
}

function safeDriveFolderName(value) {
  return normalizeText(value)
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'Без_ФИО';
}

function expenseSortTime(expense) {
  const date = expense.expenseDate
    ? `${expense.expenseDate}T23:59:59Z`
    : expense.createdAt;
  const time = new Date(date).getTime();
  return Number.isFinite(time) ? time : 0;
}

function claimSortTime(claim) {
  const date = claim.date
    ? `${claim.date}T23:59:59Z`
    : claim.createdAt;
  const time = new Date(date).getTime();
  return Number.isFinite(time) ? time : 0;
}

function taskSortTime(task) {
  const time = new Date(task.createdAt || task.updatedAt || '').getTime();
  return Number.isFinite(time) ? time : 0;
}

function hydrateExpense(expense, users) {
  const createdBy = users.find((user) => user.id === expense.createdBy);
  const expenseType = safeNormalizeExpenseType(expense.expenseType);
  return {
    id: expense.id,
    pointId: expense.pointId,
    pointName: pointName(expense.pointId),
    expenseDate: expense.expenseDate || '',
    expenseType,
    expenseTypeLabel: expenseTypeLabel(expenseType),
    amount: expense.amount,
    paymentMethod: expense.paymentMethod,
    paymentMethodLabel: expensePaymentMethodLabel(expense.paymentMethod),
    comment: normalizeLimitedText(expense.comment, 1000, 'Комментарий'),
    receipt: expense.receipt || null,
    receiptUrl: expense.receipt?.url || (expense.receipt?.id ? `/api/receipts/${expense.receipt.id}` : ''),
    googleDrive: expense.googleDrive || {
      status: 'unavailable',
      sourceUnavailable: true,
      reason: 'Статус Google Drive неизвестен.',
    },
    createdBy: expense.createdBy,
    createdByName: createdBy ? createdBy.fullName : expense.createdByName || '',
    createdAt: expense.createdAt,
    updatedAt: expense.updatedAt,
    updatedBy: expense.updatedBy,
  };
}

function hydrateRepair(repair, users, points = []) {
  const requester = users.find((user) => user.id === repair.createdBy);
  const updatedBy = users.find((user) => user.id === repair.updatedBy);
  const point = points.find((item) => item.id === repair.pointId);
  return {
    id: repair.id,
    pointId: repair.pointId,
    pointName: pointName(repair.pointId),
    pointAddress: normalizeText(point?.address),
    title: repair.title,
    description: repair.description,
    priority: repair.priority,
    priorityLabel: repairPriorityLabel(repair.priority),
    status: repair.status,
    statusLabel: repairStatusLabel(repair.status),
    createdBy: repair.createdBy,
    createdByName: requester ? requester.fullName : repair.createdByName || '',
    createdAt: repair.createdAt,
    updatedAt: repair.updatedAt,
    updatedBy: repair.updatedBy,
    updatedByName: updatedBy ? updatedBy.fullName : '',
    attachments: normalizeRepairAttachments(repair.attachments)
      .map((attachment) => sanitizeRepairAttachment(attachment, repair.id)),
  };
}

function hydrateClaim(claim, users, actor = null) {
  const guiltyEmployee = users.find((user) => user.id === claim.guiltyEmployeeId);
  const createdBy = users.find((user) => user.id === claim.createdBy);
  const status = normalizeClaimStatus(claim.status || 'withheld');
  const showCompany = actor ? canViewClaimCompany(actor) : true;
  return {
    id: claim.id,
    date: claim.date,
    amount: claim.amount,
    pointId: claim.pointId,
    pointName: pointName(claim.pointId),
    claimNumber: claim.claimNumber,
    company: showCompany ? claim.company : '',
    status,
    statusLabel: claimStatusLabel(status),
    resolutionDate: claim.resolutionDate || '',
    resolutionDateLabel: claimResolutionDateLabel(status),
    guiltyEmployeeId: claim.guiltyEmployeeId,
    guiltyEmployeeName: guiltyEmployee ? guiltyEmployee.fullName : claim.guiltyEmployeeName || '',
    comment: claim.comment,
    attachments: normalizeClaimAttachments(claim.attachments)
      .map((attachment) => sanitizeClaimAttachment(attachment, claim.id)),
    createdBy: claim.createdBy,
    createdByName: createdBy ? createdBy.fullName : claim.createdByName || '',
    createdAt: claim.createdAt,
    updatedAt: claim.updatedAt,
    updatedBy: claim.updatedBy,
  };
}

function scheduleKey(pointId, month) {
  return `${pointId}:${month}`;
}

function getDaysInMonth(month) {
  const [year, monthIndex] = month.split('-').map(Number);
  if (monthIndex < 1 || monthIndex > 12) {
    throw new ApiError(400, 'Некорректный месяц.');
  }
  return new Date(year, monthIndex, 0).getDate();
}

function premiumForPoint(user, month, schedules, pointId) {
  const premium = month ? premiumForMonth(user, month) : inactivePremium();
  if (!premium.active || !schedules || !pointId) {
    return { ...premium, assignedPointId: '' };
  }

  const assignedPointId = premiumTargetPointId(schedules, month, user);
  const appliesToPoint = assignedPointId === pointId;
  return {
    active: appliesToPoint,
    amount: appliesToPoint ? premium.amount : '0',
    startDate: premium.startDate,
    assignedPointId,
  };
}

function applyMonthlyPremiumDistribution(schedules, users, month) {
  for (const point of POINTS) {
    const key = scheduleKey(point.id, month);
    const schedule = schedules[key];
    if (!schedule || !Array.isArray(schedule.rows)) continue;
    schedule.rows = applyPremiumToScheduleRows(schedule.rows, users, schedules, month, point.id);
  }
}

function applyPremiumToScheduleRows(rows, users, schedules, month, pointId) {
  return rows.map((row) => {
    const linkedUser = scheduleUserForRow(row, users);
    if (!linkedUser) return row;
    if (scheduleRowType(row, linkedUser) === 'runner') {
      return {
        ...row,
        bonusExtra: '',
        premiumActive: false,
        premiumStartDate: '',
        premiumAssignedPointId: '',
      };
    }

    const premium = premiumForMonth(linkedUser, month);
    if (!premium.active) {
      return {
        ...row,
        bonusExtra: '',
        premiumActive: false,
        premiumStartDate: premium.startDate,
        premiumAssignedPointId: '',
      };
    }

    const assignedPointId = premiumTargetPointId(schedules, month, linkedUser);
    const appliesToPoint = assignedPointId === pointId;
    return {
      ...row,
      bonusExtra: appliesToPoint ? premium.amount : '0',
      premiumActive: appliesToPoint,
      premiumStartDate: premium.startDate,
      premiumAssignedPointId: assignedPointId,
    };
  });
}

function applyMonthlyClaimDistribution(schedules, users, claims, month) {
  for (const point of POINTS) {
    const key = scheduleKey(point.id, month);
    const schedule = schedules[key];
    if (!schedule || !Array.isArray(schedule.rows)) continue;
    schedule.rows = applyClaimsToScheduleRows(schedule.rows, users, schedules, claims, month, point.id);
  }
}

function applyClaimsToScheduleRows(rows, users, schedules, claims, month, pointId) {
  const distribution = claimDistributionForMonth(schedules, users, claims, month);
  return rows.map((row) => {
    const linkedUser = scheduleUserForRow(row, users);
    if (!linkedUser) {
      return {
        ...row,
        claims: '',
        claimAssignedPointId: '',
      };
    }
    if (scheduleRowType(row, linkedUser) === 'runner') {
      return {
        ...row,
        claims: '',
        claimAssignedPointId: '',
      };
    }

    const claimsByPoint = distribution.get(linkedUser.id);
    if (!claimsByPoint || !claimsByPoint.size) {
      return {
        ...row,
        claims: '',
        claimAssignedPointId: '',
      };
    }

    const amount = claimsByPoint.get(pointId) || 0;
    const assignedPointId = amount
      ? pointId
      : [...claimsByPoint.keys()][0] || '';
    return {
      ...row,
      claims: amount ? numberToScheduleValue(amount) : '0',
      claimAssignedPointId: assignedPointId,
    };
  });
}

function claimDistributionForMonth(schedules, users, claims, month) {
  const usersById = new Map(users.map((user) => [user.id, user]));
  const grouped = new Map();
  for (const claim of normalizeClaims(claims)) {
    if (claim.status !== 'withheld') continue;
    if (claimPayrollDate(claim).slice(0, 7) !== month || !usersById.has(claim.guiltyEmployeeId)) continue;
    const employee = usersById.get(claim.guiltyEmployeeId);
    if (employee.role === 'admin' || employee.role === 'owner') continue;
    if (!POINTS.some((point) => point.id === claim.pointId)) continue;
    const byPoint = grouped.get(claim.guiltyEmployeeId) || new Map();
    byPoint.set(claim.pointId, (byPoint.get(claim.pointId) || 0) + toNumber(claim.amount));
    grouped.set(claim.guiltyEmployeeId, byPoint);
  }
  return grouped;
}

function claimPayrollDate(claim) {
  if (!claim || claim.status !== 'withheld') return '';
  return normalizeDateInput(claim.resolutionDate || claim.date);
}

function claimTargetPointId(schedules, month, employeeId, fallbackPointId) {
  const fallback = POINTS.some((point) => point.id === fallbackPointId)
    ? fallbackPointId
    : POINTS[0].id;
  let winnerPointId = fallback;
  let winnerCount = -1;

  for (const point of POINTS) {
    const schedule = schedules[scheduleKey(point.id, month)];
    const row = Array.isArray(schedule?.rows)
      ? schedule.rows.find((item) => normalizeText(item.employeeId) === employeeId)
      : null;
    const count = countWorkedDays(row);
    if (count > winnerCount || (count === winnerCount && point.id === fallback)) {
      winnerPointId = point.id;
      winnerCount = count;
    }
  }

  return winnerCount > 0 ? winnerPointId : fallback;
}

function toNumber(value) {
  const number = Number(String(value || '').replace(',', '.'));
  return Number.isFinite(number) ? number : 0;
}

function numberToScheduleValue(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '';
  return String(Math.round((number + Number.EPSILON) * 100) / 100);
}

function premiumTargetPointId(schedules, month, user) {
  const fallbackPointId = defaultPremiumPointIdForUser(user);
  let winnerPointId = fallbackPointId;
  let winnerCount = -1;

  for (const point of POINTS) {
    const schedule = schedules[scheduleKey(point.id, month)];
    const row = Array.isArray(schedule?.rows)
      ? schedule.rows.find((item) => scheduleUserForRow(item, [user])?.id === user.id)
      : null;
    const count = countWorkedDays(row);
    if (count > winnerCount) {
      winnerPointId = point.id;
      winnerCount = count;
    }
  }

  return winnerCount > 0 ? winnerPointId : fallbackPointId;
}

function defaultPremiumPointIdForUser(user) {
  const allowed = user?.role === 'owner'
    ? allPointIds()
    : normalizeAllowedPoints(user?.allowedPoints || []);
  return POINTS.find((point) => allowed.includes(point.id))?.id || POINTS[0].id;
}

function countWorkedDays(row) {
  if (!row?.days || typeof row.days !== 'object') return 0;
  return Object.values(row.days).filter((value) => {
    if (!value || typeof value !== 'object') return false;
    return Boolean(normalizeText(value.rateRub) || normalizeText(value.issuedCount) || normalizeText(value.runnerHours));
  }).length;
}

function scheduleUserForRow(row, users) {
  if (!row) return null;
  return row.employeeId
    ? users.find((user) => user.id === row.employeeId) || null
    : users.find((user) => sameEmployeeName(user.fullName, row.employeeName)) || null;
}

function scheduleSummaryForActor(rows, actor, month) {
  if (canViewScheduleFinancials(actor)) return rows;
  const personal = rows.filter((row) => row.employeeId === actor.id);
  const masked = sanitizeScheduleRowsForActor(personal, actor);
  // Return only the employee's net total, never the individual financial inputs.
  return masked.map((row, i) => ({
    ...row,
    personalSalaryTotal: calculateSchedulePayrollSummary(personal[i], getDaysInMonth(month)).salaryTotal,
  }));
}

function sanitizeScheduleRowsForActor(rows, actor) {
  if (canViewScheduleFinancials(actor)) return rows;
  return rows.map((row) => ({
    ...row,
    advanceCard: '',
    salaryCard: '',
    manualAdvance: '',
    bonusExtra: '',
    premiumActive: false,
    premiumStartDate: '',
    premiumAssignedPointId: '',
  }));
}

function sanitizeScheduleEmployeeOptionsForActor(employeeOptions, actor) {
  if (canViewScheduleFinancials(actor)) return employeeOptions;
  return employeeOptions.map((employee) => ({
    ...employee,
    premium: inactivePremium(),
  }));
}

function mergeSelfScheduleRows(existingRows, normalizedRows, actorId) {
  const existingByEmployeeId = new Map(existingRows.map((row) => [row.employeeId, row]));
  const selfRows = normalizedRows
    .filter((row) => row.employeeId === actorId)
    .map((row) => preserveFinancialScheduleFields(existingByEmployeeId.get(row.employeeId), row));
  return [
    ...existingRows.filter((row) => row.employeeId !== actorId),
    ...selfRows,
  ];
}

function preserveFinancialScheduleFields(existingRow, row) {
  return {
    ...row,
    advanceCard: existingRow?.advanceCard || '',
    salaryCard: existingRow?.salaryCard || '',
    manualAdvance: existingRow?.manualAdvance || '',
    bonusExtra: existingRow?.bonusExtra || '',
    premiumActive: Boolean(existingRow?.premiumActive),
    premiumStartDate: existingRow?.premiumStartDate || '',
    premiumAssignedPointId: existingRow?.premiumAssignedPointId || '',
  };
}

function scheduleEmployeeOptions(actor, users, month = null, schedules = null, pointId = null) {
  const availableUsers = canManageAllSchedule(actor)
    ? users.filter((user) => !isArchivedUser(user))
    : users.filter((user) => user.id === actor.id && !isArchivedUser(user));

  return mapScheduleEmployeeOptions(
    availableUsers.filter((user) => user.role !== 'runner'),
    month,
    schedules,
    pointId,
  );
}

function scheduleDisplayEmployeeOptions(actor, users, month = null, schedules = null, pointId = null) {
  const availableUsers = canManageAllSchedule(actor) || isEmployeeLikeRole(actor.role)
    ? users.filter((user) => !isArchivedUser(user))
    : users.filter((user) => user.id === actor.id && !isArchivedUser(user));

  return mapScheduleEmployeeOptions(
    availableUsers.filter((user) => user.role !== 'runner'),
    month,
    schedules,
    pointId,
  );
}

function scheduleRunnerOptions(actor, users, month = null, schedules = null, pointId = null) {
  if (!canManageAllSchedule(actor) && actor.role !== 'runner') return [];
  const availableUsers = canManageAllSchedule(actor)
    ? users.filter((user) => !isArchivedUser(user))
    : users.filter((user) => user.id === actor.id && !isArchivedUser(user));
  return mapScheduleEmployeeOptions(
    availableUsers.filter((user) => user.role === 'runner'),
    month,
    schedules,
    pointId,
  );
}

function scheduleValidationEmployeeOptions(actor, users, month = null, schedules = null, pointId = null) {
  const options = [
    ...scheduleEmployeeOptions(actor, users, month, schedules, pointId),
    ...scheduleRunnerOptions(actor, users, month, schedules, pointId),
  ];
  if (!canManageAllSchedule(actor) || !month || !pointId) return options;

  // Archiving blocks new assignments, not settlement of rows already saved in this month and point.
  const savedRows = schedules?.[scheduleKey(pointId, month)]?.rows || [];
  const savedUserIds = new Set(savedRows.map((row) => scheduleUserForRow(row, users)?.id).filter(Boolean));
  const archivedUsers = users.filter((user) => isArchivedUser(user) && savedUserIds.has(user.id));
  return [...options, ...mapScheduleEmployeeOptions(archivedUsers, month, schedules, pointId)];
}

function mapScheduleEmployeeOptions(users, month = null, schedules = null, pointId = null) {
  return users
    .filter((user) => userAssignedToSchedulePoint(user, pointId))
    .map((user) => {
      const premium = user.role === 'runner'
        ? inactivePremium()
        : month ? premiumForPoint(user, month, schedules, pointId) : inactivePremium();
      return {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        role: user.role,
        roleLabel: ROLE_LABELS[user.role],
        rowType: scheduleRowTypeForRole(user.role),
        premium,
      };
    });
}

function scheduleRowTypeForRole(role) {
  return role === 'runner' ? 'runner' : 'employee';
}

function scheduleRowType(row, linkedUser = null) {
  if (linkedUser) return scheduleRowTypeForRole(linkedUser.role);
  return row?.rowType === 'runner' ? 'runner' : 'employee';
}

function userAssignedToSchedulePoint(user, pointId = null) {
  if (!user) return false;
  if (!pointId) return user.role !== 'owner';
  if (user.role === 'owner') return false;
  return normalizeAllowedPoints(user.allowedPoints || []).includes(pointId);
}

function scheduleRowBelongsToPoint(row, users, pointId) {
  const linkedUser = scheduleUserForRow(row, users);
  if (!linkedUser) return true;
  return userAssignedToSchedulePoint(linkedUser, pointId);
}

function normalizeScheduleRemovedEmployeeIds(value) {
  const seen = new Set();
  const result = [];
  for (const id of arrayFromInput(value)) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function resolveScheduleRemovedEmployeeIds(saved, rows, removedEmployeeIds) {
  const submittedIds = new Set(
    rows.map((row) => normalizeText(row.employeeId)).filter(Boolean),
  );
  const candidates = [
    ...normalizeScheduleRemovedEmployeeIds(saved?.removedEmployeeIds),
    ...normalizeScheduleRemovedEmployeeIds(removedEmployeeIds),
    ...(Array.isArray(saved?.rows)
      ? saved.rows.map((row) => normalizeText(row.employeeId)).filter(Boolean)
      : []),
  ];
  const seen = new Set();
  const result = [];
  for (const id of candidates) {
    if (!id || submittedIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function claimEmployeeOptions(actor, users) {
  const availableUsers = canManageClaims(actor)
    ? users
    : users.filter((user) => user.id === actor.id);
  return availableUsers
    .filter((user) => !isArchivedUser(user))
    .map((user) => ({
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      role: user.role,
      roleLabel: ROLE_LABELS[user.role],
    }))
    .sort((left, right) => left.fullName.localeCompare(right.fullName, 'ru'));
}

function hydrateScheduleRows(rows, users, daysInMonth, month = null) {
  return rows.map((row) => {
    const linkedUser = row.employeeId
      ? users.find((user) => user.id === row.employeeId)
      : users.find((user) => sameEmployeeName(user.fullName, row.employeeName));
    const rowType = scheduleRowType(row, linkedUser);
    const premium = month && linkedUser ? premiumForMonth(linkedUser, month) : inactivePremium();
    const savedBonus = normalizeOptionalNumber(row.bonusExtra, 'Премия');
    const bonusExtra = rowType === 'runner' ? '' : premium.active ? premium.amount : '';

    return {
      id: row.id || crypto.randomUUID(),
      employeeId: linkedUser ? linkedUser.id : row.employeeId || null,
      employeeName: linkedUser ? linkedUser.fullName : normalizeText(row.employeeName),
      rowType,
      advanceCard: rowType === 'runner' ? '' : normalizeOptionalNumber(row.advanceCard, 'Аванс на карту'),
      salaryCard: rowType === 'runner' ? '' : normalizeOptionalNumber(row.salaryCard, 'ЗП на карту'),
      manualAdvance: rowType === 'runner' ? '' : normalizeManualAdvance(row.manualAdvance),
      bonusExtra: rowType === 'runner' ? '' : linkedUser ? bonusExtra : savedBonus,
      premiumActive: rowType === 'runner' ? false : linkedUser ? premium.active : Boolean(savedBonus),
      premiumStartDate: rowType === 'runner' ? '' : linkedUser ? premium.startDate : normalizeDateInput(row.premiumStartDate),
      claims: rowType === 'runner' ? '' : normalizeOptionalNumber(row.claims, 'Претензии'),
      claimAssignedPointId: rowType === 'runner' ? '' : normalizeText(row.claimAssignedPointId),
      days: normalizeScheduleDays(row.days || {}, daysInMonth, rowType),
    };
  }).filter((row) => row.employeeName);
}

function sameEmployeeName(left, right) {
  return normalizeText(left).toLowerCase() === normalizeText(right).toLowerCase();
}

function normalizeManualAdvance(value) {
  if (value == null) return '';
  const text = String(value).trim();
  if (typeof value === 'string' && !text) return '';
  if (!['string', 'number'].includes(typeof value) || !/^\d*([,.]\d{1,2})?$/.test(text)
    || !(Number(text.replace(',', '.')) > 0)) {
    throw new ApiError(400, 'Аванс ручной: укажите положительную сумму с точностью до копеек или очистите поле.');
  }
  return normalizeOptionalNumber(text, 'Аванс ручной');
}

function checkManualAdvanceVersion(saved, previous) {
  if (normalizeManualAdvance(saved?.manualAdvance) !== normalizeManualAdvance(previous)) {
    throw new ApiError(409, 'Ручной аванс уже изменён. Обновите данные и проверьте сумму.');
  }
}

function validateScheduleRowsForSave(month, rows, employeeOptions, saved, actor) {
  const normalized = validateScheduleRows(month, rows, employeeOptions);
  if (!canManageAllSchedule(actor)) return normalized;
  const previous = new Map((saved?.rows || []).map((row) => [row.employeeId, row]));
  normalized.forEach((row, i) => {
    if (row.rowType === 'runner') return;
    const existing = previous.get(row.employeeId);
    // Older clients omit the field. Only an explicit empty value clears it.
    if (!Object.hasOwn(rows[i], 'manualAdvance')) row.manualAdvance = existing?.manualAdvance || '';
    if (Object.hasOwn(rows[i], 'previousManualAdvance')) {
      checkManualAdvanceVersion(existing, rows[i].previousManualAdvance);
    }
  });
  return normalized;
}

function validateScheduleRows(month, rows, employeeOptions = null) {
  if (!Array.isArray(rows)) {
    throw new ApiError(400, 'Строки графика должны быть массивом.');
  }
  if (rows.length > 200) {
    throw new ApiError(400, 'Слишком много строк в графике.');
  }

  const daysInMonth = getDaysInMonth(month);
  const employeesById = new Map((employeeOptions || []).map((employee) => [employee.id, employee]));
  const seenEmployees = new Set();

  return rows.map((row, index) => {
    const employeeId = normalizeText(row.employeeId);
    const employee = employeeId ? employeesById.get(employeeId) : null;

    if (employeeOptions && !employee) {
      throw new ApiError(403, `Строка ${index + 1}: выберите сотрудника из доступного справочника. Обновите график и проверьте выбранного сотрудника.`);
    }

    const employeeName = employee ? employee.fullName : normalizeText(row.employeeName);
    if (!employeeName) {
      throw new ApiError(400, 'Сотрудник в графике обязателен.');
    }
    if (employeeName.length > 120) {
      throw new ApiError(400, 'Имя сотрудника в графике слишком длинное.');
    }
    const uniqueKey = employee ? employee.id : employeeName.toLowerCase();
    if (seenEmployees.has(uniqueKey)) {
      throw new ApiError(400, 'В графике есть повторяющийся сотрудник.');
    }
    seenEmployees.add(uniqueKey);

    const rowType = scheduleRowType(row, employee);
    const days = normalizeScheduleDays(row.days || {}, daysInMonth, rowType);
    const advanceCard = rowType === 'runner' ? '' : normalizeOptionalNumber(row.advanceCard, 'Аванс на карту');
    const salaryCard = rowType === 'runner' ? '' : normalizeOptionalNumber(row.salaryCard, 'ЗП на карту');
    const premium = employee?.premium || inactivePremium();
    const bonusExtra = rowType === 'runner'
      ? ''
      : employee
      ? (premium.active ? premium.amount : '')
      : normalizeOptionalNumber(row.bonusExtra, 'Премия');

    return {
      id: row.id || crypto.randomUUID(),
      employeeId: employee ? employee.id : employeeId || null,
      employeeName,
      rowType,
      advanceCard,
      salaryCard,
      manualAdvance: rowType === 'runner' ? '' : normalizeManualAdvance(row.manualAdvance),
      bonusExtra,
      premiumActive: rowType === 'runner' ? false : employee ? premium.active : Boolean(bonusExtra),
      premiumStartDate: rowType === 'runner' ? '' : employee ? premium.startDate : normalizeDateInput(row.premiumStartDate),
      claims: '',
      claimAssignedPointId: '',
      days,
    };
  });
}

function normalizeScheduleDays(rawDays, daysInMonth, rowType = 'employee') {
  const days = {};
  for (const [day, rawValue] of Object.entries(rawDays || {})) {
    const dayNumber = Number(day);
    if (!Number.isInteger(dayNumber) || dayNumber < 1 || dayNumber > daysInMonth) {
      throw new ApiError(400, 'В графике есть дата за пределами выбранного месяца.');
    }
    const value = filterDayMetricsForRowType(normalizeDayMetrics(rawValue), rowType);
    if (value) days[String(dayNumber)] = value;
  }
  return days;
}

function normalizeDayMetrics(rawValue) {
  if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    const rateRub = normalizeOptionalNumber(rawValue.rateRub, 'Ставка, руб');
    const issuedCount = normalizeOptionalInteger(rawValue.issuedCount, 'Выдано, шт');
    const runnerHours = normalizeOptionalNumber(rawValue.runnerHours, 'Кол-во часов');
    if (rateRub === '' && issuedCount === '' && runnerHours === '') return null;
    return { rateRub, issuedCount, runnerHours };
  }

  // Legacy schedule cells used to be a free-form shift value. Keep old data readable
  // but do not try to reinterpret a shift as rate or parcel count.
  return null;
}

function filterDayMetricsForRowType(value, rowType) {
  if (!value) return null;
  if (rowType === 'runner') {
    return value.runnerHours === '' ? null : { runnerHours: value.runnerHours };
  }
  if (value.rateRub === '' && value.issuedCount === '') return null;
  return { rateRub: value.rateRub, issuedCount: value.issuedCount };
}

function normalizeOptionalNumber(value, label, maximum = 10_000_000) {
  const text = normalizeText(value);
  if (!text) return '';
  const number = Number(text.replace(',', '.'));
  if (!Number.isFinite(number) || number < 0) {
    throw new ApiError(400, `${label} должна быть неотрицательным числом.`);
  }
  if (number > maximum) {
    throw new ApiError(400, `${label}: значение не должно превышать ${maximum.toLocaleString('ru-RU')}.`);
  }
  return String(number);
}

function normalizePercentage(value, label, defaultValue = '') {
  const text = normalizeText(value);
  const source = text || normalizeText(defaultValue);
  if (!source) return '';
  const normalized = source.replace(/\s*%\s*$/, '').replace(',', '.');
  const number = Number(normalized);
  if (!Number.isFinite(number) || number < 0 || number > 100) {
    throw new ApiError(400, `${label} должна быть числом от 0 до 100.`);
  }
  return String(number);
}

function normalizeOptionalInteger(value, label) {
  const text = normalizeText(value);
  if (!text) return '';
  if (!/^\d+$/.test(text)) {
    throw new ApiError(400, `${label} должно быть целым неотрицательным числом.`);
  }
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number > 10000000) {
    throw new ApiError(400, `${label} слишком большое.`);
  }
  return String(number);
}

const buckets = new Map();

function ensureRate(req, scope, limit, windowMs) {
  const ip = req.socket.remoteAddress || 'local';
  const key = `${scope}:${ip}`;
  const now = Date.now();
  const bucket = buckets.get(key) || [];
  const fresh = bucket.filter((stamp) => now - stamp < windowMs);
  fresh.push(now);
  buckets.set(key, fresh);
  if (fresh.length > limit) {
    throw new ApiError(429, 'Слишком много попыток. Повторите позже.');
  }
}

function startServer() {
  const store = createStore();
  const managed = process.env.CLIENT_DELIVERY === 'standard';
  const server = http.createServer(createRequestHandler(store, { standardClient: managed, healthchecks: managed }));
  server.listen(PORT, () => {
    const url = `http://localhost:${PORT}`;
    store.audit('server.started', { url, dataDir: store.dataDir || 'supabase' });
    console.log(`Сайт графиков работ запущен: ${url}`);
    console.log(`Данные и логи: ${store.dataDir || 'supabase'}`);
  });
  return server;
}

if (require.main === module || (process.env.VERCEL && !process.env.VERCEL_API_ADAPTER)) {
  startServer();
}

module.exports = {
  ApiError,
  Store,
  SupabaseStore,
  POINTS,
  ROLE_LABELS,
  archiveUserInStore,
  buildAdminPayrollReport,
  buildAssistantContextForUser,
  buildEmployeePayrollReport,
  buildExpenseReport,
  buildManagementReport,
  buildRunnerReport,
  createCaptchaChallenge,
  createRequestHandler,
  createStore,
  generatePassword,
  hashPassword,
  initializeRetailPointCostHistories,
  normalizeRussianPhone,
  retailPointCompanyOptions,
  resetUserPasswordAsOwner,
  normalizeEmail,
  permissionsFor,
  reportDirectoryForUser,
  sanitizeUser,
  sendPasswordEmail,
  startServer,
  validateRegistration,
  validateScheduleRows,
  verifyCaptcha,
  verifyPassword,
};
