'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const {
  ApiError,
  Store,
  SupabaseStore,
  archiveUserInStore,
  buildAdminPayrollReport,
  buildAssistantContextForUser,
  buildEmployeePayrollReport,
  buildExpenseReport,
  buildManagementReport,
  buildRunnerReport,
  createCaptchaChallenge,
  createRequestHandler,
  initializeRetailPointCostHistories,
  permissionsFor,
  reportDirectoryForUser,
  retailPointCompanyOptions,
  resetUserPasswordAsOwner,
  sendPasswordEmail,
  validateRegistration,
  validateScheduleRows,
  verifyCaptcha,
  verifyPassword,
} = require('../lib/app');
const {
  assistantStatus,
  createTencentMemoryClient,
  handleAssistantMessage,
  resolveAssistantConfig,
} = require('../lib/ai-assistant');

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-schedule-'));
  return new Store(dir);
}

function googleDrivePublicPermissionRequests(requests, fileId) {
  return requests.filter((request) => (
    request.url === `https://www.googleapis.com/drive/v3/files/${fileId}/permissions?supportsAllDrives=true&fields=id`
    && request.options.method === 'POST'
  ));
}

function assertGoogleDrivePublicPermission(request) {
  assert.equal(request.options.headers.Authorization.startsWith('Bearer '), true);
  assert.deepEqual(JSON.parse(request.options.body), {
    role: 'reader',
    type: 'anyone',
    allowFileDiscovery: false,
  });
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  };
}

test('assistant status exposes readiness without leaking secrets', () => {
  const env = {
    OPENAI_API_KEY: 'sk-openai-secret',
    OPENAI_MODEL: 'gpt-test',
    TENCENT_MEMORY_ENDPOINT: 'https://memory.example/v3',
    TENCENT_MEMORY_API_KEY: 'sk-memory-secret',
    TENCENT_MEMORY_SERVICE_ID: 'tdai-mem-123',
    TENCENT_MEMORY_TEAM_ID: 'team-a',
    TENCENT_MEMORY_AGENT_ID: 'agent-a',
  };

  const config = resolveAssistantConfig(env);
  const status = assistantStatus(env);

  assert.equal(config.memory.endpoint, 'https://memory.example');
  assert.equal(status.enabled, true);
  assert.equal(status.openAiConfigured, true);
  assert.equal(status.tencentMemoryConfigured, true);
  assert.equal(status.model, 'gpt-test');
  assert.equal(status.openAiBaseUrlHost, 'api.openai.com');
  assert.equal(status.openAiTimeoutMs, 45000);
  assert.equal(status.openAiMaxOutputTokens, 2500);
  assert.equal(status.openAiReasoningEffort, null);
  assert.equal(status.openAiTextVerbosity, null);
  assert.equal(status.memory.endpointHost, 'memory.example');
  assert.equal(status.memory.hasApiKey, true);
  assert.equal(status.memory.hasServiceId, true);
  assert.deepEqual(status.memory.missing, []);
  assert.equal(JSON.stringify(status).includes('sk-openai-secret'), false);
  assert.equal(JSON.stringify(status).includes('sk-memory-secret'), false);
});

test('assistant status explains missing TencentDB memory credentials', () => {
  const status = assistantStatus({ OPENAI_API_KEY: 'sk-openai-secret' });

  assert.equal(status.tencentMemoryConfigured, false);
  assert.equal(status.memory.endpointHost, 'memory.tdai.tencentyun.com');
  assert.equal(status.memory.hasApiKey, false);
  assert.equal(status.memory.hasServiceId, false);
  assert.deepEqual(status.memory.missing, [
    'TENCENT_MEMORY_API_KEY',
    'TENCENT_MEMORY_SERVICE_ID',
  ]);
  assert.equal(JSON.stringify(status).includes('sk-openai-secret'), false);
});

test('TencentDB memory client uses v3 routes and isolation fields', async () => {
  const config = resolveAssistantConfig({
    TENCENT_MEMORY_ENDPOINT: 'https://memory.example',
    TENCENT_MEMORY_API_KEY: 'sk-memory-secret',
    TENCENT_MEMORY_SERVICE_ID: 'tdai-mem-123',
    TENCENT_MEMORY_TEAM_ID: 'team-a',
    TENCENT_MEMORY_AGENT_ID: 'agent-a',
  });
  const requests = [];
  const client = createTencentMemoryClient(config.memory, async (url, options) => {
    requests.push({ url, options });
    return jsonResponse({ code: 0, data: { items: [{ type: 'fact', content: 'test memory' }] } });
  });

  const result = await client.searchAtomic('график на сегодня', {
    sessionId: 'sess-12345',
    userId: 'user 1',
  });

  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://memory.example/v3/atomic/search');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer sk-memory-secret');
  assert.equal(requests[0].options.headers['x-tdai-service-id'], 'tdai-mem-123');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    team_id: 'team-a',
    agent_id: 'agent-a',
    user_id: 'user_1',
    session_id: 'sess-12345',
    query: 'график на сегодня',
    limit: 5,
  });
});

test('assistant message recalls memory, calls OpenAI, and captures clean conversation', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith('/v3/atomic/search')) {
      return jsonResponse({ code: 0, data: { items: [{ type: 'fact', content: 'Пользователь любит короткие ответы.' }] } });
    }
    if (url.endsWith('/v3/core/read')) {
      return jsonResponse({ code: 0, data: { content: 'Пользователь управляет торговыми точками.' } });
    }
    if (url.endsWith('/v3/scenario/ls')) {
      return jsonResponse({ code: 0, data: { entries: [{ path: 'crm/графики.md' }] } });
    }
    if (url.endsWith('/v3/conversation/add')) {
      return jsonResponse({ code: 0, data: { total_count: 2 } });
    }
    if (url.endsWith('/responses')) {
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'gpt-test');
      assert.equal(body.reasoning, undefined);
      assert.deepEqual(body.text, { format: { type: 'text' } });
      assert.equal(body.input.includes('<relevant-memories>'), true);
      assert.equal(body.instructions.includes('<user-profile>'), true);
      assert.equal(body.input.includes('Контекст CRM'), true);
      return jsonResponse({ output: [{ content: [{ text: 'Сегодня проверьте график и открытые заявки.' }] }] });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await handleAssistantMessage({
    user: { id: 'user 1', fullName: 'Тестовый Владелец', role: 'owner' },
    appContext: { text: 'Контекст CRM: есть открытая заявка.' },
    message: 'Что важно сегодня?',
    sessionId: 'sess-12345',
    fetchImpl,
    env: {
      OPENAI_API_KEY: 'sk-openai-secret',
      OPENAI_MODEL: 'gpt-test',
      TENCENT_MEMORY_ENDPOINT: 'https://memory.example',
      TENCENT_MEMORY_API_KEY: 'sk-memory-secret',
      TENCENT_MEMORY_SERVICE_ID: 'tdai-mem-123',
      TENCENT_MEMORY_TEAM_ID: 'team-a',
      TENCENT_MEMORY_AGENT_ID: 'agent-a',
    },
  });

  assert.equal(result.answer, 'Сегодня проверьте график и открытые заявки.');
  assert.equal(result.memory.recall.used, true);
  assert.equal(result.memory.capture.status, 'captured');

  const capture = requests.find((request) => request.url.endsWith('/v3/conversation/add'));
  const captureBody = JSON.parse(capture.options.body);
  assert.deepEqual(captureBody.messages.map((item) => item.role), ['user', 'assistant']);
  assert.equal(captureBody.messages[0].content, 'Что важно сегодня?');
  assert.equal(captureBody.messages[0].content.includes('<relevant-memories>'), false);
  assert.equal(captureBody.session_id, 'sess-12345');
});

test('assistant message retries when OpenAI spends output budget before text', async () => {
  const openAiBodies = [];
  const fetchImpl = async (url, options) => {
    if (!url.endsWith('/responses')) {
      throw new Error(`Unexpected URL: ${url}`);
    }
    const body = JSON.parse(options.body);
    openAiBodies.push(body);
    if (openAiBodies.length === 1) {
      return jsonResponse({
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'reasoning', content: [] }],
        usage: {
          output_tokens: body.max_output_tokens,
          output_tokens_details: { reasoning_tokens: body.max_output_tokens },
        },
      });
    }
    return jsonResponse({
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Готово, помощник отвечает.' }] }],
    });
  };

  const result = await handleAssistantMessage({
    user: { id: 'user-1', fullName: 'Тестовый Владелец', role: 'owner' },
    appContext: { text: 'Контекст CRM.' },
    message: 'Проверь помощника',
    sessionId: 'sess-12345',
    fetchImpl,
    env: {
      OPENAI_API_KEY: 'sk-openai-secret',
      OPENAI_MODEL: 'gpt-5',
    },
  });

  assert.equal(result.answer, 'Готово, помощник отвечает.');
  assert.equal(openAiBodies.length, 2);
  assert.equal(openAiBodies[0].max_output_tokens, 2500);
  assert.deepEqual(openAiBodies[0].reasoning, { effort: 'low' });
  assert.deepEqual(openAiBodies[0].text, { format: { type: 'text' }, verbosity: 'low' });
  assert.equal(openAiBodies[1].max_output_tokens, 5000);
  assert.deepEqual(openAiBodies[1].reasoning, { effort: 'minimal' });
});

test('assistant message reports OpenAI network failures clearly', async () => {
  const networkError = new TypeError('fetch failed');
  networkError.cause = { code: 'ENOTFOUND', name: 'Error' };

  await assert.rejects(
    () => handleAssistantMessage({
      user: { id: 'user-1', fullName: 'Тестовый Владелец', role: 'owner' },
      appContext: { text: 'Контекст CRM.' },
      message: 'Проверь помощника',
      sessionId: 'sess-12345',
      fetchImpl: async (url) => {
        if (url.endsWith('/responses')) throw networkError;
        throw new Error(`Unexpected URL: ${url}`);
      },
      env: {
        OPENAI_API_KEY: 'sk-openai-secret',
        OPENAI_MODEL: 'gpt-test',
      },
    }),
    (error) => error.status === 502 && /OPENAI_BASE_URL/.test(error.message),
  );
});

test('assistant message translates OpenAI quota errors', async () => {
  await assert.rejects(
    () => handleAssistantMessage({
      user: { id: 'user-1', fullName: 'Тестовый Владелец', role: 'owner' },
      appContext: { text: 'Контекст CRM.' },
      message: 'Проверь помощника',
      sessionId: 'sess-12345',
      fetchImpl: async (url) => {
        if (url.endsWith('/responses')) {
          return jsonResponse({
            error: {
              message: 'You exceeded your current quota.',
              type: 'insufficient_quota',
              code: 'insufficient_quota',
            },
          }, 429);
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
      env: {
        OPENAI_API_KEY: 'sk-openai-secret',
        OPENAI_MODEL: 'gpt-test',
      },
    }),
    (error) => error.status === 429 && /OpenAI API Platform/.test(error.message),
  );
});

test('assistant CRM context omits retail point credentials', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Assistant Context',
    phone: '+79990000201',
    email: 'owner-assistant-context@example.com',
    password: 'OwnerPass123',
  });
  store.updateRetailPoint(owner, 'moscow_6231', {
    name: 'МОСКВА_6231',
    internet: {
      provider: 'Test ISP',
      payment: 'invoice',
      contractNumber: 'CONTRACT-1',
      contractHolder: 'CRMZona',
      tariff: 'Business',
      login: 'secret-router-login',
      password: 'secret-router-password',
    },
    video: {
      operator: 'Video Co',
      camerasCount: '4',
      contractNumber: 'VIDEO-1',
      contractHolder: 'CRMZona',
      tariff: 'Archive',
      login: 'secret-video-login',
      password: 'secret-video-password',
    },
  });

  const context = await buildAssistantContextForUser(store, owner);

  assert.equal(context.text.includes('Test ISP'), true);
  assert.equal(context.text.includes('secret-router-login'), false);
  assert.equal(context.text.includes('secret-router-password'), false);
  assert.equal(context.text.includes('secret-video-login'), false);
  assert.equal(context.text.includes('secret-video-password'), false);
});

test('registration validates all required fields', () => {
  assert.throws(
    () => validateRegistration({ fullName: '', phone: '', email: '' }),
    (error) => error instanceof ApiError && error.status === 400 && error.details.length === 3,
  );

  const value = validateRegistration({
    fullName: 'Иван Петров',
    phone: '+7 (999) 111-22-33',
    email: 'IVAN@example.com',
  });

  assert.deepEqual(value, {
    fullName: 'Иван Петров',
    lastName: 'Иван',
    firstName: 'Петров',
    middleName: '',
    phone: '+7 (999) 111-22-33',
    email: 'ivan@example.com',
  });

  const splitValue = validateRegistration({
    lastName: 'Иванов',
    firstName: 'Иван',
    middleName: 'Иванович',
    phone: '9991112233',
    email: 'IVANOV@example.com',
  });

  assert.deepEqual(splitValue, {
    fullName: 'Иванов Иван Иванович',
    lastName: 'Иванов',
    firstName: 'Иван',
    middleName: 'Иванович',
    phone: '+7 (999) 111-22-33',
    email: 'ivanov@example.com',
  });
});

test('captcha challenge verifies the registration answer', () => {
  const captcha = createCaptchaChallenge();
  const [, left, operation, right] = captcha.question.match(/^(\d+) ([+-]) (\d+)/);
  const answer = operation === '+'
    ? Number(left) + Number(right)
    : Number(left) - Number(right);

  assert.equal(verifyCaptcha(captcha.token, String(answer)), true);
  assert.throws(
    () => verifyCaptcha(captcha.token, String(answer + 1)),
    (error) => error instanceof ApiError && error.status === 400,
  );
});

test('first user becomes owner and next users become employees', () => {
  const store = createTempStore();
  const owner = store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000001',
      email: 'owner@example.com',
    }),
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    ...validateRegistration({
      fullName: 'Петр Сотрудник',
      phone: '+79990000002',
      email: 'employee@example.com',
    }),
    password: 'EmployeePass123',
  });

  assert.equal(owner.role, 'owner');
  assert.equal(employee.role, 'employee');
  assert.equal(store.getUserByPhone('9990000002').email, 'employee@example.com');
});

test('self-registered user can be created as employee without access rights', () => {
  const store = createTempStore();
  const user = store.createUser({
    ...validateRegistration({
      fullName: 'Новый Пользователь',
      phone: '+79990000009',
      email: 'fresh@example.com',
    }),
    password: 'FreshPass123',
    role: 'employee',
    allowInitialOwner: false,
  });

  assert.equal(user.role, 'employee');
  assert.deepEqual(user.allowedSections, []);
  assert.deepEqual(user.allowedPoints, []);
});

test('new account types are available', () => {
  const store = createTempStore();
  store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000031',
      email: 'owner-roles@example.com',
    }),
    password: 'OwnerPass123',
  });

  const installer = store.createUser({
    fullName: 'Иван Монтажник',
    phone: '+79990000032',
    email: 'installer@example.com',
    password: 'InstallerPass123',
    role: 'installer',
  });
  const partner = store.createUser({
    fullName: 'Петр Партнер',
    phone: '+79990000033',
    email: 'partner@example.com',
    password: 'PartnerPass123',
    role: 'partner',
  });
  const runner = store.createUser({
    fullName: 'Сергей Бегунок',
    phone: '+79990000034',
    email: 'runner@example.com',
    password: 'RunnerPass123',
    role: 'runner',
    unofficialSalary: '10000',
  });

  assert.equal(installer.roleLabel, 'Монтажник');
  assert.equal(partner.roleLabel, 'Партнер');
  assert.equal(runner.roleLabel, 'Бегунок');
  assert.equal(runner.unofficialSalary, '');
});

test('admin can manage employees but cannot change employee section access', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Employee Access',
    phone: '+79990000131',
    email: 'owner-employee-access@example.com',
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Admin Employee Access',
    phone: '+79990000132',
    email: 'admin-employee-access@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedPoints: ['moscow_6231'],
  });
  const employee = store.createUser({
    fullName: 'Employee With Sections',
    phone: '+79990000133',
    email: 'employee-with-sections@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['schedule', 'claims'],
    allowedPoints: ['krasnogorsk_466'],
  });

  const adminPermissions = permissionsFor(admin);
  assert.equal(adminPermissions.canViewUsers, true);
  assert.equal(adminPermissions.canManageRoles, true);
  assert.equal(adminPermissions.allowedSections.includes('employees'), true);

  const updated = store.updateUser(admin, employee.id, {
    ...employee,
    position: 'Senior employee',
    role: 'admin',
    allowedSections: ['expenses'],
    allowedPoints: ['moscow_6231'],
  });

  assert.equal(updated.position, 'Senior employee');
  assert.equal(updated.role, 'employee');
  assert.deepEqual(updated.allowedSections, ['schedule', 'claims']);
  assert.deepEqual(updated.allowedPoints, ['krasnogorsk_466', 'moscow_6231']);
  assert.throws(
    () => store.updateUserRole(admin, employee.id, 'admin'),
    (error) => error instanceof ApiError && error.status === 403,
  );
  assert.equal(owner.role, 'owner');
});

test('employee archive hides user from active schedule options and clears sessions', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Archive Employee',
    phone: '+79990000134',
    email: 'owner-archive-employee@example.com',
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Archive Target Employee',
    phone: '+79990000135',
    email: 'archive-target-employee@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedPoints: ['moscow_6231'],
  });
  const sessionId = store.createSession(employee.id);

  const archived = await archiveUserInStore(store, owner, employee.id, true);
  assert.equal(archived.archived, true);
  assert.equal(Boolean(archived.archivedAt), true);
  assert.equal(store.getSession(sessionId), null);

  const archivedSchedule = store.getSchedule('moscow_6231', '2026-08', owner);
  assert.equal(archivedSchedule.employeeOptions.some((option) => option.id === employee.id), false);
  assert.equal(archivedSchedule.rows.some((row) => row.employeeId === employee.id), false);
  await assert.rejects(
    () => resetUserPasswordAsOwner(store, owner, employee.id),
    (error) => error instanceof ApiError && error.status === 400,
  );

  const restored = await archiveUserInStore(store, owner, employee.id, false);
  assert.equal(restored.archived, false);
  assert.equal(restored.archivedAt, '');

  const activeSchedule = store.getSchedule('moscow_6231', '2026-08', owner);
  assert.equal(activeSchedule.employeeOptions.some((option) => option.id === employee.id), true);
  assert.equal(activeSchedule.rows.some((row) => row.employeeId === employee.id), true);
});

test('retail point access belongs only to one admin', () => {
  const store = createTempStore();
  store.createUser({
    fullName: 'Owner User',
    phone: '+79990000034',
    email: 'owner-admin-points@example.com',
    password: 'OwnerPass123',
  });
  store.createUser({
    fullName: 'Admin One',
    phone: '+79990000035',
    email: 'admin-one@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['points'],
    allowedPoints: ['moscow_6231'],
  });
  store.createUser({
    fullName: 'Partner User',
    phone: '+79990000037',
    email: 'partner-with-points@example.com',
    password: 'PartnerPass123',
    role: 'partner',
    allowedSections: ['points'],
    allowedPoints: ['krasnogorsk_466'],
  });

  assert.throws(
    () => store.createUser({
      fullName: 'Admin Two',
      phone: '+79990000036',
      email: 'admin-two@example.com',
      password: 'AdminPass123',
      role: 'admin',
      allowedSections: ['points'],
      allowedPoints: ['moscow_6231'],
    }),
    (error) => error instanceof ApiError && error.status === 409,
  );
});

test('admin payroll report calculates monthly payout fields', () => {
  const report = buildAdminPayrollReport([
    {
      id: 'admin-1',
      fullName: 'Anna Admin',
      role: 'admin',
      allowedPoints: ['moscow_6231', 'krasnogorsk_466'],
      unofficialSalary: '50000',
      premiumHistory: [
        { active: true, amount: '7000', startDate: '2026-07-01' },
      ],
    },
    {
      id: 'employee-1',
      fullName: 'Ivan Employee',
      role: 'employee',
      allowedPoints: ['moscow_6231'],
      unofficialSalary: '30000',
    },
  ], {
    adminPayroll: {
      '2026-07': {
        rows: {
          'admin-1': {
            advanceCard: '10000',
            salaryCard: '5000',
            advanceExtra: '2000',
            fines: '1000',
            comment: 'Checked',
          },
        },
      },
    },
  }, '2026-07', [
    {
      id: 'claim-admin-1',
      date: '2026-06-15',
      resolutionDate: '2026-07-15',
      amount: '250',
      pointId: 'moscow_6231',
      claimNumber: 'A-1',
      company: 'Marketplace',
      status: 'withheld',
      guiltyEmployeeId: 'admin-1',
    },
    {
      id: 'claim-admin-annulled',
      date: '2026-07-15',
      resolutionDate: '2026-07-17',
      amount: '999',
      pointId: 'moscow_6231',
      claimNumber: 'A-1-A',
      company: 'Marketplace',
      status: 'annulled',
      guiltyEmployeeId: 'admin-1',
    },
    {
      id: 'claim-admin-next-month',
      date: '2026-07-20',
      resolutionDate: '2026-08-01',
      amount: '777',
      pointId: 'moscow_6231',
      claimNumber: 'A-1-B',
      company: 'Marketplace',
      status: 'withheld',
      guiltyEmployeeId: 'admin-1',
    },
    {
      id: 'claim-admin-new',
      date: '2026-07-16',
      amount: '999',
      pointId: 'moscow_6231',
      claimNumber: 'A-2',
      company: 'Marketplace',
      status: 'new',
      guiltyEmployeeId: 'admin-1',
    },
  ]);

  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].fullName, 'Anna Admin');
  assert.equal(report.rows[0].bonusPoints, '6000');
  assert.equal(report.rows[0].premium, '7000');
  assert.equal(report.rows[0].fines, '1250');
  assert.equal(report.rows[0].payable, '44750');
  assert.equal(report.rows[0].comment, 'Checked');
});

test('employee payroll report calculates monthly schedule totals', () => {
  const users = [
    {
      id: 'owner-1',
      fullName: 'Owner User',
      role: 'owner',
      allowedPoints: ['moscow_6231', 'krasnogorsk_466'],
      allowedSections: ['reports', 'schedule'],
    },
    {
      id: 'employee-1',
      fullName: 'Ivan Employee',
      role: 'employee',
      allowedPoints: ['moscow_6231'],
      premiumHistory: [
        { active: true, amount: '500', startDate: '2026-07-01' },
      ],
    },
  ];
  const schedules = {
    'moscow_6231:2026-07': {
      pointId: 'moscow_6231',
      month: '2026-07',
      removedEmployeeIds: [],
      rows: [
        {
          id: 'row-1',
          employeeId: 'employee-1',
          employeeName: 'Ivan Employee',
          advanceCard: '50',
          salaryCard: '20',
          bonusExtra: '500',
          claims: '30',
          days: {
            1: { rateRub: '100', issuedCount: '2' },
            16: { rateRub: '200', issuedCount: '3' },
          },
        },
      ],
    },
  };
  const claims = [
    {
      id: 'claim-1',
      date: '2026-06-20',
      resolutionDate: '2026-07-20',
      amount: '30',
      pointId: 'moscow_6231',
      guiltyEmployeeId: 'employee-1',
      status: 'withheld',
    },
  ];

  const report = buildEmployeePayrollReport(users, schedules, claims, '2026-07', users[0]);

  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].fullName, 'Ivan Employee');
  assert.equal(report.rows[0].pointId, 'moscow_6231');
  assert.equal(report.rows[0].issuedTotal, '5');
  assert.equal(report.rows[0].rateFirstHalf, '100');
  assert.equal(report.rows[0].advanceCard, '50');
  assert.equal(report.rows[0].rateSecondHalf, '200');
  assert.equal(report.rows[0].salaryCard, '20');
  assert.equal(report.rows[0].bonus, '25');
  assert.equal(report.rows[0].premium, '500');
  assert.equal(report.rows[0].claims, '30');
  assert.equal(report.rows[0].advanceTotal, '50');
  assert.equal(report.rows[0].salaryTotal, '675');
  assert.equal(report.rows[0].payrollFund, '795');
  assert.equal(report.totals.payrollFund, '795');
  assert.equal(report.totals.manualAdvance, '0');

  schedules['moscow_6231:2026-07'].rows[0].manualAdvance = '700,50';
  const edited = buildEmployeePayrollReport(users, schedules, claims, '2026-07', users[0]);
  assert.equal(edited.rows[0].manualAdvance, '700.5');
  assert.equal(edited.totals.manualAdvance, '700.5');
  assert.equal(edited.rows[0].advanceTotal, '50');
  assert.equal(edited.rows[0].salaryTotal, '-25.5');
  assert.equal(edited.totals.salaryTotal, '-25.5');
  assert.equal(edited.rows[0].payrollFund, '1495.5');
  assert.equal(edited.totals.payrollFund, '1495.5');
});

test('employee payroll report access shows all points and supports admin ownership metadata', () => {
  const users = [
    {
      id: 'viewer-1',
      fullName: 'Report Viewer',
      role: 'employee',
      allowedSections: ['reports'],
      allowedReports: ['employee-payroll'],
      allowedPoints: ['moscow_6231'],
    },
    {
      id: 'admin-moscow',
      fullName: 'Admin Moscow',
      role: 'admin',
      allowedPoints: ['moscow_6231'],
      allowedSections: ['reports'],
    },
    {
      id: 'admin-krasnogorsk',
      fullName: 'Admin Krasnogorsk',
      role: 'admin',
      allowedPoints: ['krasnogorsk_466'],
      allowedSections: ['reports'],
    },
    {
      id: 'employee-moscow',
      fullName: 'Employee Moscow',
      role: 'employee',
      allowedPoints: ['moscow_6231'],
    },
    {
      id: 'employee-krasnogorsk',
      fullName: 'Employee Krasnogorsk',
      role: 'employee',
      allowedPoints: ['krasnogorsk_466'],
    },
  ];
  const schedules = {
    'moscow_6231:2026-07': {
      pointId: 'moscow_6231',
      month: '2026-07',
      removedEmployeeIds: [],
      rows: [{
        id: 'row-moscow',
        employeeId: 'employee-moscow',
        employeeName: 'Employee Moscow',
        days: { 1: { rateRub: '100', issuedCount: '1' } },
      }],
    },
    'krasnogorsk_466:2026-07': {
      pointId: 'krasnogorsk_466',
      month: '2026-07',
      removedEmployeeIds: [],
      rows: [{
        id: 'row-krasnogorsk',
        employeeId: 'employee-krasnogorsk',
        employeeName: 'Employee Krasnogorsk',
        days: { 1: { rateRub: '200', issuedCount: '2' } },
      }],
    },
  };

  const report = buildEmployeePayrollReport(users, schedules, [], '2026-07', users[0]);
  const pointIds = [...new Set(report.rows.map((row) => row.pointId))].sort();
  const krasnogorskRow = report.rows.find((row) => row.pointId === 'krasnogorsk_466');
  const moscowRow = report.rows.find((row) => row.pointId === 'moscow_6231');

  assert.deepEqual(pointIds, ['krasnogorsk_466', 'moscow_6231']);
  assert.equal(report.adminOptions.length, 2);
  assert.deepEqual(krasnogorskRow.adminIds, ['admin-krasnogorsk']);
  assert.deepEqual(moscowRow.adminIds, ['admin-moscow']);
});

test('report access can be scoped per employee', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Reports Scope',
    phone: '+79990000201',
    email: 'owner-report-scope@example.com',
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Employee Reports Scope',
    phone: '+79990000202',
    email: 'employee-report-scope@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['reports'],
    allowedReports: ['employee-payroll'],
  });

  assert.deepEqual(employee.allowedReports, ['employee-payroll']);
  assert.deepEqual(reportDirectoryForUser(employee).map((report) => report.id), ['employee-payroll']);

  const updated = store.updateUser(owner, employee.id, {
    ...employee,
    allowedSections: [],
    allowedReports: ['admin-payroll'],
  });

  assert.deepEqual(updated.allowedReports, []);
  assert.deepEqual(reportDirectoryForUser(updated).map((report) => report.id), []);
});

test('expense report is available by default for report-enabled managers', () => {
  const store = createTempStore();
  store.createUser({
    fullName: 'Owner Expense Report',
    phone: '+79990000203',
    email: 'owner-expense-report@example.com',
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Admin Expense Report',
    phone: '+79990000204',
    email: 'admin-expense-report@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['reports'],
    unofficialSalary: '1',
  });
  const partner = store.createUser({
    fullName: 'Partner Expense Report',
    phone: '+79990000205',
    email: 'partner-expense-report@example.com',
    password: 'PartnerPass123',
    role: 'partner',
    allowedSections: ['reports'],
  });

  assert.deepEqual(admin.allowedReports, ['expense-report']);
  assert.deepEqual(partner.allowedReports, ['expense-report']);
  assert.deepEqual(reportDirectoryForUser(admin).map((report) => report.id), ['expense-report']);
  assert.deepEqual(reportDirectoryForUser(partner).map((report) => report.id), ['expense-report']);
});

test('expense report summarizes monthly expenses by point and payment method', () => {
  const users = [
    { id: 'admin-expense-author', fullName: 'Админ Автор' },
    { id: 'partner-expense-author', fullName: 'Партнер Автор' },
  ];
  const expenses = [
    {
      id: 'expense-1',
      pointId: 'moscow_6231',
      expenseDate: '2026-08-03',
      amount: '100',
      paymentMethod: 'cash',
      comment: 'Канцелярия',
      createdBy: 'admin-expense-author',
      createdAt: '2026-08-03T10:00:00.000Z',
    },
    {
      id: 'expense-2',
      pointId: 'moscow_6231',
      expenseDate: '2026-08-04',
      amount: '250.5',
      paymentMethod: 'corp_card',
      createdBy: 'partner-expense-author',
      createdAt: '2026-08-04T10:00:00.000Z',
    },
    {
      id: 'expense-3',
      pointId: 'krasnogorsk_466',
      expenseDate: '2026-08-05',
      amount: '300',
      paymentMethod: 'card',
      createdBy: 'admin-expense-author',
      createdAt: '2026-08-05T10:00:00.000Z',
    },
    {
      id: 'expense-4',
      pointId: 'moscow_6231',
      expenseDate: '2026-08-06',
      amount: '400',
      paymentMethod: 'bank_account',
      createdBy: 'admin-expense-author',
      createdAt: '2026-08-06T10:00:00.000Z',
    },
    {
      id: 'expense-5',
      pointId: 'moscow_6231',
      expenseDate: '2026-09-01',
      amount: '999',
      paymentMethod: 'cash',
      createdBy: 'admin-expense-author',
      createdAt: '2026-09-01T10:00:00.000Z',
    },
  ];

  const report = buildExpenseReport(users, expenses, '2026-08');
  const moscow = report.points.find((point) => point.pointId === 'moscow_6231');
  const krasnogorsk = report.points.find((point) => point.pointId === 'krasnogorsk_466');

  assert.equal(report.expenses.length, 4);
  assert.equal(report.expenses.find((expense) => expense.paymentMethod === 'bank_account').paymentMethodLabel, 'С р/с');
  assert.equal(report.expenses[3].comment, 'Канцелярия');
  assert.equal(moscow.cashTotal, '100');
  assert.equal(moscow.cardTotal, '250.5');
  assert.equal(moscow.total, '750.5');
  assert.equal(krasnogorsk.cashTotal, '0');
  assert.equal(krasnogorsk.cardTotal, '300');
  assert.equal(krasnogorsk.total, '300');
  assert.deepEqual(report.totals, {
    cashTotal: '100',
    cardTotal: '550.5',
    total: '1050.5',
    count: 4,
  });
  assert.deepEqual(report.authorOptions.map((author) => author.id), [
    'admin-expense-author',
    'partner-expense-author',
  ]);
});

test('runner report summarizes monthly substitution hours by employee and point', () => {
  const users = [
    { id: 'runner-alpha', fullName: 'Бегунок Альфа', role: 'runner' },
    { id: 'runner-beta', fullName: 'Бегунок Бета', role: 'runner' },
    { id: 'employee-main', fullName: 'Обычный Сотрудник', role: 'employee' },
  ];
  const schedules = {
    'moscow_6231:2026-11': {
      pointId: 'moscow_6231',
      month: '2026-11',
      rows: [
        {
          employeeId: 'runner-alpha',
          rowType: 'runner',
          days: {
            1: { runnerHours: '5.5' },
            2: { runnerHours: '2', rateRub: '999' },
          },
        },
        {
          employeeId: 'employee-main',
          rowType: 'employee',
          days: { 1: { rateRub: '1000', issuedCount: '4' } },
        },
      ],
    },
    'krasnogorsk_466:2026-11': {
      pointId: 'krasnogorsk_466',
      month: '2026-11',
      rows: [
        {
          employeeId: 'runner-alpha',
          rowType: 'runner',
          days: { 3: { runnerHours: '4' } },
        },
        {
          employeeId: 'runner-beta',
          rowType: 'runner',
          days: { 3: { runnerHours: '' } },
        },
      ],
    },
    'moscow_6231:2026-12': {
      pointId: 'moscow_6231',
      month: '2026-12',
      rows: [{
        employeeId: 'runner-beta',
        rowType: 'runner',
        days: { 1: { runnerHours: '9' } },
      }],
    },
  };

  const report = buildRunnerReport(users, schedules, '2026-11');
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].employeeId, 'runner-alpha');
  assert.equal(report.rows[0].hoursTotal, '11.5');
  assert.deepEqual(report.rows[0].points.map((point) => ({
    pointId: point.pointId,
    hours: point.hours,
  })), [
    { pointId: 'krasnogorsk_466', hours: '4' },
    { pointId: 'moscow_6231', hours: '7.5' },
  ]);
  assert.deepEqual(report.totals, { hoursTotal: '11.5' });
});

function partnerReportFixture() {
  const month = '2026-11';
  const pointIds = ['moscow_6231', 'krasnogorsk_466'];
  const reportIds = ['employee-payroll', 'admin-payroll', 'expense-report', 'runner-report'];
  const partner = {
    id: 'report-partner', role: 'partner', fullName: 'Report Partner',
    allowedSections: ['reports'], allowedReports: reportIds,
    reportAccessDefaultsVersion: 1, allowedPoints: [pointIds[0]],
  };
  const users = [
    { id: 'report-owner', role: 'owner', fullName: 'Report Owner' },
    partner,
    ...pointIds.map((pointId, index) => ({
      id: `admin-${index}`, role: 'admin', fullName: `Admin ${index}`,
      allowedPoints: [pointId], allowedSections: ['reports'], allowedReports: reportIds,
      unofficialSalary: '10000',
    })),
    { id: 'shared-worker', role: 'employee', fullName: 'Shared Worker', allowedPoints: pointIds,
      premiumHistory: [{ active: true, amount: '500', startDate: '2026-01-01' }] },
    { id: 'hidden-worker', role: 'employee', fullName: 'Hidden Worker', allowedPoints: [pointIds[1]] },
    { id: 'shared-runner', role: 'runner', fullName: 'Shared Runner' },
    { id: 'hidden-runner', role: 'runner', fullName: 'Hidden Runner' },
  ];
  const schedules = Object.fromEntries(pointIds.map((pointId, index) => [`${pointId}:${month}`, {
    pointId, month, rows: [
      { employeeId: 'shared-worker', days: index === 0
        ? { 1: { rateRub: '100', issuedCount: '2' } }
        : { 1: { rateRub: '200', issuedCount: '4' }, 2: { rateRub: '200', issuedCount: '4' } } },
      { employeeId: 'shared-runner', rowType: 'runner', days: { 1: { runnerHours: index === 0 ? '5.5' : '8' } } },
      ...(index === 1 ? [{ employeeId: 'hidden-runner', rowType: 'runner', days: { 1: { runnerHours: '3' } } }] : []),
    ],
  } ]));
  const expenses = pointIds.flatMap((pointId, index) => ['cash', 'corp_card', 'card', 'bank_account'].map((paymentMethod, n) => ({
    id: `expense-${index}-${n}`, pointId, expenseDate: `${month}-02`, amount: index === 0 ? '100' : '900',
    paymentMethod, createdBy: `admin-${index}`, comment: index === 0 ? 'Visible comment' : 'Hidden comment',
    receipt: { id: `receipt-${index}-${n}`, fileName: `receipt-${index}-${n}.pdf`, mimeType: 'application/pdf' },
  })));
  const claims = [{ id: 'shared-claim', pointId: pointIds[1], guiltyEmployeeId: 'shared-worker',
    status: 'withheld', amount: '30', date: `${month}-02`, resolutionDate: `${month}-03` }];
  return { month, pointIds, reportIds, partner, users, schedules, expenses, claims };
}

test('partner payroll scopes rows, totals and filter metadata without reallocating premiums or claims', () => {
  const { users, schedules, claims, month, partner, pointIds } = partnerReportFixture();
  const globalReport = buildEmployeePayrollReport(users, schedules, claims, month);
  const report = buildEmployeePayrollReport(users, schedules, claims, month, partner);
  assert.deepEqual(report.rows, globalReport.rows.filter((row) => row.pointId === pointIds[0]));
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].premium, '0');
  assert.equal(report.rows[0].claims, '0');
  assert.equal(globalReport.rows.find((row) => row.pointId === pointIds[1] && row.employeeId === 'shared-worker').premium, '500');
  assert.equal(report.totals.payrollFund, '110');
  assert.deepEqual(report.adminOptions.map((admin) => [admin.id, admin.pointIds]), [['admin-0', [pointIds[0]]]]);
  assert.equal(JSON.stringify(report).includes(pointIds[1]), false);
  for (const allowedPoints of [[], undefined, ['unknown-point']]) {
    const empty = buildEmployeePayrollReport(users, schedules, claims, month, { ...partner, allowedPoints });
    assert.deepEqual(empty.rows, []);
    assert.deepEqual(empty.adminOptions, []);
    assert.ok(Object.values(empty.totals).every((value) => value === '0'));
  }
  for (const role of ['owner', 'admin', 'employee']) {
    assert.deepEqual(buildEmployeePayrollReport(users, schedules, claims, month, { ...partner, role }).rows, globalReport.rows);
  }
});

test('partner expenses hide foreign details, receipts and authors and recalculate payment totals', () => {
  const { users, expenses, month, partner, pointIds } = partnerReportFixture();
  const report = buildExpenseReport(users, expenses, month, partner);
  assert.deepEqual(report.points.map((point) => point.pointId), [pointIds[0]]);
  assert.equal(report.expenses.length, 4);
  assert.deepEqual(report.totals, { cashTotal: '100', cardTotal: '200', total: '400', count: 4 });
  assert.deepEqual(report.authorOptions.map((author) => author.id), ['admin-0']);
  for (const hidden of [pointIds[1], 'receipt-1-', 'Hidden comment', 'admin-1']) {
    assert.equal(JSON.stringify(report).includes(hidden), false);
  }
  const empty = buildExpenseReport(users, expenses, month, { ...partner, allowedPoints: [] });
  assert.deepEqual(empty.points, []);
  assert.deepEqual(empty.expenses, []);
  assert.deepEqual(empty.authorOptions, []);
  assert.deepEqual(empty.totals, { cashTotal: '0', cardTotal: '0', total: '0', count: 0 });
  assert.equal(buildExpenseReport(users, expenses, month, { ...partner, role: 'admin' }).totals.total, '4000');
});

test('partner runner hours include only assigned points and no foreign-only runners', () => {
  const { users, schedules, month, partner, pointIds } = partnerReportFixture();
  const report = buildRunnerReport(users, schedules, month, partner);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].employeeId, 'shared-runner');
  assert.equal(report.rows[0].hoursTotal, '5.5');
  assert.deepEqual(report.rows[0].points.map((point) => point.pointId), [pointIds[0]]);
  assert.deepEqual(report.totals, { hoursTotal: '5.5' });
  assert.equal(buildRunnerReport(users, schedules, month, { ...partner, role: 'admin' }).totals.hoursTotal, '16.5');
  const empty = buildRunnerReport(users, schedules, month, { ...partner, allowedPoints: [] });
  assert.deepEqual(empty.rows, []);
  assert.deepEqual(empty.totals, { hoursTotal: '0' });
});

test('partner admin payroll requires all administrator points, not just an overlap', () => {
  const { users, month, partner, pointIds } = partnerReportFixture();
  users.push(
    { id: 'shared-admin', role: 'admin', fullName: 'Shared Admin', allowedPoints: pointIds, unofficialSalary: '20000' },
    { id: 'unassigned-admin', role: 'admin', fullName: 'Unassigned Admin', allowedPoints: [], unofficialSalary: '30000' },
  );
  const reports = { adminPayroll: { [month]: { rows: {
    'admin-0': { advanceCard: '100', comment: 'Visible admin comment' },
    'shared-admin': { comment: 'Hidden admin comment' },
  } } } };
  const all = buildAdminPayrollReport(users, reports, month);
  const report = buildAdminPayrollReport(users, reports, month, [], partner);
  assert.deepEqual(report.rows, all.rows.filter((row) => row.employeeId === 'admin-0'));
  assert.equal(report.rows[0].payable, '12900');
  assert.equal(JSON.stringify(report).includes('Hidden admin comment'), false);
  assert.deepEqual(buildAdminPayrollReport(users, reports, month, [], { ...partner, allowedPoints: [] }).rows, []);
  assert.deepEqual(buildAdminPayrollReport(users, reports, month, [], { ...partner, allowedPoints: pointIds }).rows,
    all.rows.filter((row) => row.employeeId !== 'unassigned-admin'));
  assert.deepEqual(buildAdminPayrollReport(users, reports, month, [], { ...partner, role: 'admin' }).rows, all.rows);
  const employeeReport = buildEmployeePayrollReport(users, {}, [], month, partner);
  assert.deepEqual(employeeReport.adminOptions.find((admin) => admin.id === 'shared-admin').pointIds, [pointIds[0]]);
});

test('report HTTP APIs enforce current partner point and report permissions on every request', async (t) => {
  const store = createTempStore();
  const { users, schedules, expenses, claims, month, pointIds, partner, reportIds } = partnerReportFixture();
  store.saveJson('users.json', users);
  store.saveJson('schedules.json', schedules);
  store.saveJson('expenses.json', expenses);
  store.saveJson('claims.json', claims);
  const server = http.createServer(createRequestHandler(store));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); fs.rmSync(store.dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/api/reports`;
  const headers = { Cookie: `session=${store.createSession(partner.id)}`, 'Content-Type': 'application/json' };
  const getReport = (id, extra = '') => fetch(`${base}/${id}?month=${month}${extra}`, { headers });
  const ownerHeaders = { Cookie: `session=${store.createSession('report-owner')}` };
  const adminHeaders = { Cookie: `session=${store.createSession('admin-0')}` };
  for (const id of reportIds) {
    const response = await getReport(id, `&pointId=${pointIds[1]}&allowedPoints=${pointIds[1]}&role=owner`);
    assert.equal(response.status, 200, id);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const payload = await response.json();
    assert.equal(payload.canManage, false);
    assert.equal(JSON.stringify(payload).includes(pointIds[1]), false, id);
    assert.equal(JSON.stringify(payload).includes('hidden-worker'), false, id);
    if (id === 'admin-payroll') assert.deepEqual(payload.report.rows.map((row) => row.employeeId), ['admin-0']);
    for (const otherHeaders of [ownerHeaders, adminHeaders]) {
      const unrestricted = await fetch(`${base}/${id}?month=${month}`, { headers: otherHeaders });
      assert.equal(unrestricted.status, 200);
      const full = await unrestricted.json();
      assert.ok(JSON.stringify(full).includes(id === 'admin-payroll' ? 'admin-1' : pointIds[1]), id);
    }
  }
  assert.equal((await getReport('management-report')).status, 403);
  assert.equal((await fetch(`${base}/admin-payroll`, { method: 'POST', headers, body: JSON.stringify({ month, rows: [] }) })).status, 403);

  const changePartner = (patch) => store.saveJson('users.json', users.map((user) => user.id === partner.id ? { ...user, ...patch } : user));
  changePartner({ allowedPoints: [] });
  for (const id of reportIds) {
    const { report } = await (await getReport(id)).json();
    assert.deepEqual(report.rows || report.points, [], id);
    if (report.totals) assert.ok(Object.values(report.totals).every((value) => Number(value) === 0), id);
  }
  changePartner({ allowedPoints: [pointIds[1]] });
  for (const id of reportIds) {
    const { report } = await (await getReport(id)).json();
    assert.equal(JSON.stringify(report).includes(pointIds[0]), false, id);
    assert.ok((report.rows || report.points).length > 0, id);
    if (id === 'admin-payroll') assert.deepEqual(report.rows.map((row) => row.employeeId), ['admin-1']);
  }
  changePartner({ allowedReports: ['expense-report'] });
  assert.equal((await getReport('expense-report')).status, 200);
  assert.equal((await getReport('employee-payroll')).status, 403);
  changePartner({ allowedSections: [] });
  assert.equal((await getReport('expense-report')).status, 403);
});

test('employee payroll can change only manual advances in the original schedules, with permissions and conflict checks', async (t) => {
  const store = createTempStore();
  const { users, schedules, month, pointIds, partner, claims } = partnerReportFixture();
  const [pointId, secondPoint] = pointIds;
  const employeeId = 'shared-worker';
  const worker = users.find((user) => user.id === employeeId);
  const admin = users.find((user) => user.id === 'admin-0');
  users.find((user) => user.id === 'admin-1').allowedPoints = [];
  worker.allowedSections = ['schedule', 'reports'];
  worker.allowedReports = ['employee-payroll'];
  admin.allowedSections.push('schedule');
  store.saveJson('users.json', users);
  store.saveJson('schedules.json', schedules);
  store.saveJson('claims.json', claims);
  const server = http.createServer(createRequestHandler(store));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); fs.rmSync(store.dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/api/reports/employee-payroll`;
  const headers = (id) => ({ Cookie: `session=${store.createSession(id)}`, 'Content-Type': 'application/json' });
  const post = (id, rows) => fetch(base, { method: 'POST', headers: headers(id), body: JSON.stringify({ month, rows }) });
  const get = async (id) => (await fetch(`${base}?month=${month}`, { headers: headers(id) })).json();
  const edit = { pointId, employeeId, manualAdvance: '12,50', previous: '', days: {}, salaryCard: '999' };
  for (const id of [worker.id, partner.id, 'admin-1']) {
    assert.equal((await get(id)).canManage, false);
    assert.equal((await post(id, [edit])).status, 403);
  }
  assert.equal((await get(admin.id)).canManage, true);
  assert.equal((await post(admin.id, [edit, { ...edit, pointId: secondPoint, manualAdvance: '0' }])).status, 400);
  assert.deepEqual(store.loadJson('schedules.json', {}), schedules);
  for (const employeeId of ['shared-runner', 'report-owner', 'unknown-worker']) {
    assert.equal((await post('report-owner', [{ ...edit, employeeId }])).status, 403);
  }
  const old = store.getSchedule(pointId, month, users[0]);
  const saved = await post(admin.id, [edit, { ...edit, pointId: secondPoint, manualAdvance: '5' }]);
  assert.equal(saved.status, 200, await saved.clone().text());
  const { report } = await saved.json();
  assert.equal(report.totals.manualAdvance, '17.5');
  assert.equal(report.rows.find((row) => row.pointId === pointId).salaryTotal, '-2.5');
  assert.deepEqual(store.loadJson('schedules.json', {})[`${pointId}:${month}`].rows[0],
    { ...schedules[`${pointId}:${month}`].rows[0], manualAdvance: '12.5' });
  assert.equal(store.getSchedule(pointId, month, admin).rows.find((row) => row.employeeId === employeeId).manualAdvance, '12.5');
  assert.equal((await post('report-owner', [edit])).status, 409);
  assert.throws(() => store.saveSchedule(admin, pointId, month, old.rows.map((row) => ({
    ...row, previousManualAdvance: '', manualAdvance: '',
  }))), (e) => e.status === 409);
  assert.equal((await post('report-owner', [{ ...edit, previous: '12.5', manualAdvance: '' }])).status, 200);
  assert.equal((await get('report-owner')).report.totals.manualAdvance, '5');
  const otherMonth = '2026-12';
  assert.equal((await fetch(base, { method: 'POST', headers: headers('report-owner'),
    body: JSON.stringify({ month: otherMonth, rows: [edit] }) })).status, 200);
  assert.equal(store.getSchedule(pointId, otherMonth, admin).rows.find((row) => row.employeeId === employeeId).manualAdvance, '12.5');
  assert.equal(store.getSchedule(pointId, month, admin).rows.find((row) => row.employeeId === employeeId).manualAdvance, '');
});

test('management report combines payroll, rent, expenses, tax, and manual fields', () => {
  const users = [
    {
      id: 'employee-management',
      fullName: 'Иван Отчетный',
      role: 'employee',
      allowedPoints: ['moscow_6231'],
      premiumHistory: [
        { active: true, amount: '500', startDate: '2026-07-01' },
      ],
    },
  ];
  const schedules = {
    'moscow_6231:2026-08': {
      pointId: 'moscow_6231',
      month: '2026-08',
      rows: [{
        employeeId: 'employee-management',
        rowType: 'employee',
        days: {
          1: { rateRub: '1000', issuedCount: '10' },
          16: { rateRub: '2000', issuedCount: '20' },
        },
        advanceCard: '',
        salaryCard: '',
        bonusExtra: '500',
        claims: '',
      }],
    },
  };
  const expenses = [
    { id: 'expense-household', pointId: 'moscow_6231', expenseDate: '2026-08-02', expenseType: 'household', amount: '100', paymentMethod: 'cash' },
    { id: 'expense-internet', pointId: 'moscow_6231', expenseDate: '2026-08-03', expenseType: 'internet', amount: '300', paymentMethod: 'card' },
    { id: 'expense-video', pointId: 'moscow_6231', expenseDate: '2026-08-04', expenseType: 'video', amount: '400', paymentMethod: 'card' },
    { id: 'expense-repair', pointId: 'moscow_6231', expenseDate: '2026-08-05', expenseType: 'repair', amount: '200', paymentMethod: 'cash' },
    { id: 'expense-other', pointId: 'moscow_6231', expenseDate: '2026-08-06', expenseType: 'other', amount: '500', paymentMethod: 'card' },
    { id: 'expense-next-month', pointId: 'moscow_6231', expenseDate: '2026-09-01', expenseType: 'repair', amount: '999', paymentMethod: 'cash' },
  ];
  const retailPoints = [
    {
      id: 'moscow_6231',
      name: 'МОСКВА_6231',
      address: 'Москва, ул. Тестовая, 1',
      legalEntity: 'ОИА',
      rentCost: '20000',
      profitDistributionRate: '50',
    },
  ];
  const companies = [
    {
      id: 'company-oia',
      name: 'ИП ОИА',
      shortName: 'ОИА',
      taxRate: '8',
      pointIds: ['moscow_6231'],
    },
  ];
  const reports = {
    managementReport: {
      '2026-08': {
        updatedAt: '2026-08-31T12:00:00.000Z',
        rows: {
          moscow_6231: {
            utilities: '600',
            accountingPayrollTaxesOther: '700',
            requirementsOffset: '800',
            revenue: '9000',
            reward: '40000',
            additionalIncome: '300',
            notes: {
              rent: {
                text: 'Проверить договор аренды',
                createdBy: 'owner-1',
                createdByName: 'Owner User',
                createdAt: '2026-08-02T10:00:00.000Z',
              },
            },
          },
        },
      },
    },
  };

  const report = buildManagementReport(users, schedules, [], expenses, retailPoints, companies, reports, '2026-08');
  const row = report.rows.find((item) => item.pointId === 'moscow_6231');

  assert.equal(report.title, 'Управленческий отчет');
  assert.equal(report.updatedAt, '2026-08-31T12:00:00.000Z');
  assert.equal(row.address, 'Москва, ул. Тестовая, 1');
  assert.equal(row.companyShortName, 'ОИА');
  assert.equal(row.salary, '3650');
  assert.equal(row.rent, '20000');
  assert.equal(row.utilities, '600');
  assert.equal(row.repair, '200');
  assert.equal(row.internet, '300');
  assert.equal(row.video, '400');
  assert.equal(row.other, '500');
  assert.equal(row.accountingPayrollTaxesOther, '700');
  assert.equal(row.household, '100');
  assert.equal(row.requirementsOffset, '800');
  assert.equal(row.manager, '14000');
  assert.equal(row.totalExpenses, '41250');
  assert.equal(row.issuedTotal, '30');
  assert.equal(row.revenue, '9000');
  assert.equal(row.averageCheck, '300');
  assert.equal(row.reward, '40000');
  assert.equal(row.additionalIncome, '300');
  assert.equal(row.taxes, '3200');
  assert.equal(row.profitDistributionRate, '50');
  assert.equal(row.profit, '-2075');
  assert.equal(row.notes.rent.text, 'Проверить договор аренды');
  assert.equal(row.notes.rent.createdByName, 'Owner User');
  assert.equal(report.totals.salary, '3650');
  assert.equal(report.totals.manager, '28000');
  assert.equal(report.totals.totalExpenses, '55250');
  assert.equal(report.totals.issuedTotal, '30');
  assert.equal(report.totals.averageCheck, '300');
  assert.equal(report.totals.additionalIncome, '300');
  assert.equal(report.totals.taxes, '3200');
  assert.equal(report.totals.profit, '-9075');
  schedules['moscow_6231:2026-08'].rows[0].manualAdvance = '50';
  const afterAdvance = buildManagementReport(users, schedules, [], expenses, retailPoints, companies, reports, '2026-08');
  assert.equal(afterAdvance.rows.find((item) => item.pointId === 'moscow_6231').salary, '3700');
  assert.equal(afterAdvance.totals.salary, '3700');
  delete schedules['moscow_6231:2026-08'].rows[0].manualAdvance;
});

for (const mode of ['local', 'supabase']) test(`${mode}: dated point costs preserve monthly management reports and migrate once`, async (t) => {
  const local = createTempStore();
  t.after(() => fs.rmSync(local.dataDir, { recursive: true, force: true }));
  const owner = local.createUser({ fullName: 'Cost Owner', phone: '+79990000801', email: 'cost-owner@example.com', password: 'TestPass123!' });
  const admin = local.createUser({ fullName: 'Cost Admin', phone: '+79990000802', email: 'cost-admin@example.com', password: 'TestPass123!', role: 'admin', unofficialSalary: '1', allowedSections: ['points'] });
  const employee = { id: 'employee', role: 'employee', allowedSections: ['points'] };
  local.saveJson('retail_points.json', [
    { id: 'dated', name: 'Тестовая точка', rentCost: '10000' },
    { id: 'water', name: 'Лайково Водомат', rentCost: '2000' },
  ]);
  const store = mode === 'local' ? local : Object.assign(Object.create(SupabaseStore.prototype), {
    listUsers: async () => local.listUsers(), loadJson: async (...args) => local.loadJson(...args),
    saveJson: async (...args) => local.saveJson(...args), audit: async (...args) => local.audit(...args),
  });
  const migrated = await store.listRetailPoints(owner);
  const history = migrated.find((point) => point.id === 'dated').rentCostHistory;
  assert.deepEqual(history.map(({ value, effectiveDate }) => ({ value, effectiveDate })), [{ value: '10000', effectiveDate: '2026-01-01' }]);
  const savedMigration = local.loadJson('retail_points.json', []);
  await store.listRetailPoints(owner);
  assert.deepEqual(local.loadJson('retail_points.json', []), savedMigration);
  assert.equal(local.readAudit().filter((event) => event.action === 'retail_point.cost_history_initialized').length, 1);
  const report = (month, points = local.loadJson('retail_points.json', [])) => buildManagementReport([], {}, [], [], points, [], {}, month,
    [{ id: 'manager', name: 'Управляющий', entries: [{ value: '99999', effectiveDate: '2026-01-01' }] }]);
  for (let month = 1; month <= 12; month += 1) {
    const row = report(`2026-${String(month).padStart(2, '0')}`).rows.find((point) => point.pointId === 'water');
    assert.equal(row.manager, month < 7 ? '14000' : '0');
    assert.equal(row.totalExpenses, month < 7 ? '16000' : '2000');
  }
  const oldSeptember = report('2026-09').rows.find((point) => point.pointId === 'dated');
  const updated = await store.updateRetailPoint(admin, 'dated', {
    managerCost: '15000', managerCostEffectiveDate: '2026-10-01',
    rentCost: '12000,50', rentCostEffectiveDate: '2026-10-15',
  });
  assert.equal(updated.managerCostHistory[0].createdBy, admin.id);
  assert.ok(updated.managerCostHistory[0].createdAt);
  for (let month = 1; month <= 12; month += 1) {
    const result = report(`2026-${String(month).padStart(2, '0')}`);
    const row = result.rows.find((point) => point.pointId === 'dated');
    assert.equal(row.manager, month < 10 ? '14000' : '15000');
    assert.equal(row.rent, month < 10 ? '10000' : '12000.5');
    assert.equal(row.totalExpenses, month < 10 ? '24000' : '27000.5');
    assert.equal(Number(result.totals.manager), result.rows.reduce((sum, item) => sum + Number(item.manager), 0));
  }
  await store.updateRetailPoint(owner, 'dated', { rentCost: '0', rentCostEffectiveDate: '2027-01-01' });
  assert.equal(report('2027-01').rows.find((point) => point.pointId === 'dated').rent, '0');
  assert.deepEqual(report('2026-09').rows.find((point) => point.pointId === 'dated'), oldSeptember);
  // Stale forms and point renames cannot erase or reapply defaults.
  await store.updateRetailPoint(owner, 'dated', { comment: 'Updated', rentCostHistory: [] });
  await store.updateRetailPoint(owner, 'water', { name: 'Переименованный водомат', managerCostHistory: [] });
  assert.equal(report('2026-08').rows.find((point) => point.pointId === 'water').manager, '0');
  const snapshot = local.loadJson('retail_points.json', []);
  for (const patch of [
    { managerCost: '-1', managerCostEffectiveDate: '2026-11-01' },
    { managerCost: '15001' },
    { managerCostEffectiveDate: '2026-11-01' },
    { managerCost: '1', managerCostEffectiveDate: '2026-02-30' },
    { rentCost: '1', rentCostEffectiveDate: '2026-10-15' },
    { managerCost: '1', managerCostEffectiveDate: '2026-10-01' },
  ]) await assert.rejects(async () => store.updateRetailPoint(owner, 'dated', patch), (error) => [400, 409].includes(error.status));
  await assert.rejects(async () => store.updateRetailPoint(employee, 'dated', { rentCost: '1', rentCostEffectiveDate: '2026-12-01' }), (error) => error.status === 403);
  assert.deepEqual(local.loadJson('retail_points.json', []), snapshot);
  const restarted = new Store(local.dataDir);
  assert.equal(report('2026-10', restarted.listRetailPoints(owner)).rows.find((point) => point.pointId === 'dated').rent, '12000.5');
  assert.equal(report('2025-12').rows.find((point) => point.pointId === 'dated').manager, '0');
  assert.ok(local.readAudit().some((event) => event.action === 'retail_point.updated' && event.details.costChanges?.length === 2));
  const created = await store.createRetailPoint(owner, { name: 'Future rent', rentCost: '3333', rentCostEffectiveDate: '2027-03-01' });
  assert.equal(report('2027-02').rows.find((point) => point.pointId === created.id).rent, '0');
  assert.equal(report('2027-03').rows.find((point) => point.pointId === created.id).rent, '3333');
});

test('point cost migration preserves all other card data and is idempotent', () => {
  const source = [{ id: 'migration', name: 'ЛАЙКОВО_Водомат', rentCost: '1234', extraLegacyField: { keep: true }, internet: { password: 'secret' } }];
  const migrated = initializeRetailPointCostHistories(source);
  assert.equal(source[0].managerCostHistory, undefined);
  const { managerCostHistory, rentCostHistory, ...untouched } = migrated[0];
  assert.deepEqual(untouched, source[0]);
  assert.deepEqual(managerCostHistory.map((entry) => entry.value), ['0', '14000']);
  assert.equal(rentCostHistory[0].value, '1234');
  assert.deepEqual(initializeRetailPointCostHistories(migrated), migrated);
  assert.throws(() => initializeRetailPointCostHistories(null), /недоступен/);
  assert.throws(() => initializeRetailPointCostHistories([{ ...source[0], rentCostHistory: 'bad' }]), /повреждена/);
});

test('dated point costs save via HTTP and feed historical reports without editable report overrides', async (t) => {
  const store = createTempStore();
  const owner = store.createUser({ fullName: 'Cost API Owner', phone: '+79990000803', email: 'cost-api@example.com', password: 'TestPass123!' });
  const employee = store.createUser({ fullName: 'Cost Employee', phone: '+79990000804', email: 'cost-employee@example.com', password: 'TestPass123!' });
  store.saveJson('retail_points.json', [{ id: 'cost-api', name: 'Cost API', rentCost: '10000' }]);
  const server = http.createServer(createRequestHandler(store));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); fs.rmSync(store.dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const headers = { Cookie: `session=${store.createSession(owner.id)}`, 'Content-Type': 'application/json' };
  const patch = { rentCost: '11000', rentCostEffectiveDate: '2026-10-10', managerCost: '0', managerCostEffectiveDate: '2026-10-01' };
  const denied = await fetch(`${base}/retail-points/cost-api`, { method: 'PATCH', headers: { ...headers, Cookie: `session=${store.createSession(employee.id)}` }, body: JSON.stringify(patch) });
  assert.equal(denied.status, 403);
  const saved = await fetch(`${base}/retail-points/cost-api`, { method: 'PATCH', headers, body: JSON.stringify(patch) });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await saved.json()).point.managerCostHistory[0].value, '0');
  for (const [month, rent, manager] of [['2026-09', '10000', '14000'], ['2026-10', '11000', '0']]) {
    const response = await fetch(`${base}/reports/management-report?month=${month}`, { headers });
    assert.equal(response.status, 200);
    const row = (await response.json()).report.rows.find((item) => item.pointId === 'cost-api');
    assert.equal(row.rent, rent);
    assert.equal(row.manager, manager);
  }
  const response = await fetch(`${base}/reports/management-report`, { method: 'POST', headers,
    body: JSON.stringify({ month: '2026-10', rows: [{ pointId: 'cost-api', rent: '999', manager: '999', revenue: '500' }] }) });
  assert.equal(response.status, 200);
  const row = (await response.json()).report.rows.find((item) => item.pointId === 'cost-api');
  assert.equal(row.rent, '11000');
  assert.equal(row.manager, '0');
});

test('management revenue above ten million persists through API save, reload and store restart', async (t) => {
  const store = createTempStore();
  const owner = store.createUser({ fullName: 'Test Report Owner', phone: '+79990000001', email: 'report-owner@example.com', password: 'TestPass123!', role: 'owner' });
  const pointId = 'krasnogorsk_266';
  store.saveJson('retail_points.json', [{ id: pointId, name: 'КРАСНОГОРСК 266', address: 'Тестовый адрес' }]);
  const previousMonth = { rows: { [pointId]: { revenue: '123' } }, updatedAt: '2026-08-31T12:00:00.000Z' };
  store.saveJson('reports.json', { managementReport: { '2026-08': previousMonth } });
  const server = http.createServer(createRequestHandler(store));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(store.dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/reports/management-report`;
  const headers = { Cookie: `session=${store.createSession(owner.id)}`, 'Content-Type': 'application/json' };
  const save = (revenue, otherFields = {}) => fetch(base, { method: 'POST', headers,
    body: JSON.stringify({ month: '2026-09', rows: [{ pointId, revenue, ...otherFields }] }) });

  for (const [input, expected] of [
    ['10000000', '10000000'], ['10000000.01', '10000000.01'], ['12464119', '12464119'],
    ['12464119,25', '12464119.25'], ['0', '0'], ['', ''], ['1000000000000', '1000000000000'],
  ]) {
    const response = await save(input);
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    assert.equal(result.report.rows.find((row) => row.pointId === pointId).revenue, expected);
    assert.equal(result.report.totals.revenue, expected || '0');
    const reload = await fetch(`${base}?month=2026-09`, { headers });
    assert.equal(reload.status, 200);
    assert.equal((await reload.json()).report.rows.find((row) => row.pointId === pointId).revenue, expected);
    const restarted = new Store(store.dataDir);
    const reports = restarted.loadJson('reports.json', {});
    assert.equal(reports.managementReport['2026-09'].rows[pointId].revenue, expected);
    assert.equal(reports.managementReport['2026-08'].rows[pointId].revenue, '123');
  }

  const beforeInvalid = store.loadJson('reports.json', {});
  for (const input of ['-1', 'abc', 'Infinity', 'NaN', '1e309']) {
    const response = await save(input);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Выручка должна быть неотрицательным числом/);
    assert.deepEqual(store.loadJson('reports.json', {}), beforeInvalid);
  }
  const excessive = await save('1000000000000.01');
  assert.equal(excessive.status, 400);
  assert.match((await excessive.json()).error.replace(/\s/g, ' '), /Выручка: значение не должно превышать 1 000 000 000 000/);
  const unchangedOtherLimit = await save('12464119', { reward: '10000001' });
  assert.equal(unchangedOtherLimit.status, 400);
  assert.match((await unchangedOtherLimit.json()).error.replace(/\s/g, ' '), /Вознаграждение: значение не должно превышать 10 000 000/);
  assert.deepEqual(store.loadJson('reports.json', {}), beforeInvalid);
  assert.ok(store.readAudit().some((entry) => entry.action === 'reports.management_report_saved' && entry.details.month === '2026-09'));
});

test('management report stays unavailable to administrators', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Management Report',
    phone: '+79990000206',
    email: 'owner-management-report@example.com',
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Admin Management Report',
    phone: '+79990000207',
    email: 'admin-management-report@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['reports'],
    allowedReports: ['management-report', 'expense-report'],
    unofficialSalary: '1',
  });

  assert.equal(reportDirectoryForUser(owner).some((report) => report.id === 'management-report'), true);
  assert.deepEqual(admin.allowedReports, ['expense-report']);
  assert.equal(reportDirectoryForUser(admin).some((report) => report.id === 'management-report'), false);
  assert.equal(permissionsFor(admin).allowedReports.includes('management-report'), false);
  assert.equal(permissionsFor(owner).canViewConstants, true);
  assert.equal(permissionsFor(owner).canManageConstants, true);
  assert.equal(permissionsFor(admin).canViewConstants, false);
  assert.equal(permissionsFor(admin).canManageConstants, false);
  assert.deepEqual(store.loadJson('constants.json', [])[0], {
    id: 'manager',
    name: 'Управляющий',
    entries: [{
      id: 'manager-2026-08-01',
      value: '14000',
      effectiveDate: '2026-08-01',
      createdAt: '1970-01-01T00:00:00.000Z',
      createdBy: 'system',
    }],
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    updatedBy: 'system',
  });
});

function partnerManagementFixture() {
  const fixture = partnerReportFixture();
  const { pointIds, month } = fixture;
  const retailPoints = pointIds.map((id, index) => ({
    id, name: `Point ${index}`, address: `Address ${index}`, rentCost: String((index + 1) * 1000),
    profitDistributionRate: index === 0 ? '50' : '100', internet: { password: 'private-camera-password' },
  }));
  const companies = pointIds.map((pointId, index) => ({
    id: `company-${index}`, name: `Company ${index}`, shortName: `C${index}`,
    pointIds: [pointId], taxRate: index === 0 ? '6' : '8', bankAccount: 'private-bank-account',
  }));
  const reports = { managementReport: { [month]: { rows: Object.fromEntries(pointIds.map((id, index) => [id, {
    utilities: '50', revenue: index === 0 ? '2000' : '9000', reward: index === 0 ? '20000' : '30000',
    additionalIncome: '100', notes: { revenue: {
      text: index === 0 ? 'Visible note' : 'Hidden note', createdByName: 'Owner Test',
      createdBy: 'report-owner', createdAt: '2026-11-01T10:00:00Z',
    } },
  }])) } } };
  return { ...fixture, retailPoints, companies, reports };
}

test('partner management report scopes all data, notes and totals without changing calculations', () => {
  const f = partnerManagementFixture();
  const build = (actor) => buildManagementReport(f.users, f.schedules, f.claims, f.expenses, f.retailPoints, f.companies, f.reports, f.month, actor);
  const all = build({ role: 'owner' });
  const scoped = build(f.partner);
  assert.deepEqual(scoped.rows, all.rows.filter((row) => row.pointId === f.pointIds[0]));
  assert.equal(scoped.rows.length, 1);
  const row = scoped.rows[0];
  assert.equal(row.salary, '110');
  assert.equal(row.taxes, '1200');
  assert.equal(row.profitDistributionRate, '50');
  assert.equal(row.notes.revenue.text, 'Visible note');
  for (const [key, value] of Object.entries(scoped.totals)) assert.equal(value, row[key] || '0', key);
  for (const hidden of [f.pointIds[1], 'Address 1', 'company-1', 'Hidden note', 'private-camera-password', 'private-bank-account']) {
    assert.equal(JSON.stringify(scoped).includes(hidden), false, hidden);
  }
  for (const allowedPoints of [[], undefined, ['nonexistent']]) {
    const empty = build({ ...f.partner, allowedPoints });
    assert.deepEqual(empty.rows, []);
    assert.ok(Object.values(empty.totals).every((value) => value === '0'));
  }
  const second = build({ ...f.partner, allowedPoints: [f.pointIds[1]] });
  assert.equal(second.rows[0].number, 1);
  assert.equal(second.rows[0].salary, all.rows.find((entry) => entry.pointId === f.pointIds[1]).salary);
});

for (const mode of ['local', 'supabase']) test(`${mode}: owner can explicitly grant and revoke partner management report access`, async (t) => {
  const local = createTempStore();
  t.after(() => fs.rmSync(local.dataDir, { recursive: true, force: true }));
  const create = (name, role) => local.createUser({ fullName: `${name} Test`, role, allowedSections: ['reports'],
    email: `${name}@example.com`, phone: `+7999000${String(local.listUsers().length).padStart(4, '0')}`,
    password: 'TestPass123!', unofficialSalary: '1', allowedPoints: ['moscow_6231'] });
  const owner = create('Owner', 'owner'), partner = create('Partner', 'partner'), admin = create('Admin', 'admin');
  const store = mode === 'local' ? local : Object.assign(Object.create(SupabaseStore.prototype), {
    listUsers: async () => local.listUsers(), loadJson: async (...args) => local.loadJson(...args),
    saveJson: async (...args) => local.saveJson(...args), audit: async (...args) => local.audit(...args),
  });
  const canView = (user) => reportDirectoryForUser(user).some((report) => report.id === 'management-report');
  assert.equal(canView(partner), false);
  assert.equal(canView({ ...partner, allowedReports: undefined }), false);
  assert.equal(canView({ ...partner, allowedReports: undefined, reportAccessDefaultsVersion: 0 }), false);
  const unauthorized = await store.updateUser(admin, partner.id, { allowedReports: ['management-report'] });
  assert.equal(canView(unauthorized), false);
  const granted = await store.updateUser(owner, partner.id, { allowedReports: ['management-report'] });
  assert.equal(canView(granted), true);
  assert.equal(permissionsFor(granted).canManageReports, false);
  assert.equal(canView(new Store(local.dataDir).getUserById(partner.id)), true);
  const revoked = await store.updateUser(owner, partner.id, { allowedReports: [] });
  assert.equal(canView(revoked), false);
  for (const role of ['employee', 'runner', 'installer', 'admin']) {
    assert.equal(canView({ ...granted, role }), false, role);
  }
});

test('management HTTP report requires explicit partner permission and enforces point scope and read-only access', async (t) => {
  const store = createTempStore();
  const f = partnerManagementFixture();
  Object.assign(f.partner, { email: 'partner@example.com', phone: '+79990000901' });
  for (const [file, data] of Object.entries({ users: f.users, schedules: f.schedules, claims: f.claims,
    expenses: f.expenses, retail_points: f.retailPoints, companies: f.companies, reports: f.reports })) {
    store.saveJson(`${file}.json`, data);
  }
  const server = http.createServer(createRequestHandler(store));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); fs.rmSync(store.dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const headers = { Cookie: `session=${store.createSession(f.partner.id)}`, 'Content-Type': 'application/json' };
  const ownerHeaders = { Cookie: `session=${store.createSession('report-owner')}`, 'Content-Type': 'application/json' };
  const url = `${base}/reports/management-report?month=${f.month}`;
  const patch = async (body) => {
    const response = await fetch(`${base}/users/${f.partner.id}`, { method: 'PATCH', headers: ownerHeaders, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).user;
  };
  const directory = await (await fetch(`${base}/users`, { headers: ownerHeaders })).json();
  assert.deepEqual(directory.reports.find((report) => report.id === 'management-report').allowedRoles, ['owner', 'partner']);
  assert.equal((await fetch(url, { headers })).status, 403);
  const granted = await patch({ allowedReports: ['management-report'] });
  assert.deepEqual(granted.allowedReports, ['management-report']);
  assert.ok(granted.allowedSections.includes('reports'));
  assert.equal(granted.allowedSections.includes('points'), false);
  assert.equal(granted.allowedSections.includes('companies'), false);
  const list = await (await fetch(`${base}/reports`, { headers })).json();
  assert.deepEqual(list.reports.map((report) => report.id), ['management-report']);
  for (const allowedPoints of [[f.pointIds[0]], [], [f.pointIds[1]]]) {
    await patch({ allowedPoints });
    const response = await fetch(`${url}&pointId=${f.pointIds[1]}&role=owner`, { headers });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { report, canManage } = await response.json();
    assert.equal(canManage, false);
    assert.deepEqual(report.rows.map((row) => row.pointId), allowedPoints);
    for (const key of Object.keys(report.totals)) {
      assert.equal(report.totals[key], report.rows[0]?.[key] || '0', key);
    }
  }
  for (const path of ['companies', 'retail-points']) assert.equal((await fetch(`${base}/${path}`, { headers })).status, 403);
  const before = store.loadJson('reports.json', {});
  const deniedWrite = await fetch(`${base}/reports/management-report`, { method: 'POST', headers,
    body: JSON.stringify({ month: f.month, rows: [{ pointId: f.pointIds[1], revenue: '999999' }] }) });
  assert.equal(deniedWrite.status, 403);
  assert.deepEqual(store.loadJson('reports.json', {}), before);
  const ownerReport = await (await fetch(url, { headers: ownerHeaders })).json();
  assert.equal(ownerReport.canManage, true);
  for (const id of f.pointIds) assert.ok(ownerReport.report.rows.some((row) => row.pointId === id));
  await patch({ allowedReports: [] });
  assert.equal((await fetch(url, { headers })).status, 403);
  await patch({ allowedReports: ['management-report'], allowedSections: [] });
  assert.equal((await fetch(url, { headers })).status, 403);
});

test('development proposals are scoped by access and reviewed by owner', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Development',
    phone: '+79990000211',
    email: 'owner-development@example.com',
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Admin Development',
    phone: '+79990000212',
    email: 'admin-development@example.com',
    password: 'AdminPass123',
    role: 'admin',
  });
  const otherAdmin = store.createUser({
    fullName: 'Other Admin Development',
    phone: '+79990000213',
    email: 'other-admin-development@example.com',
    password: 'AdminPass123',
    role: 'admin',
  });
  const employee = store.createUser({
    fullName: 'Employee Development',
    phone: '+79990000214',
    email: 'employee-development@example.com',
    password: 'EmployeePass123',
    role: 'employee',
  });
  const employeeWithDevelopment = store.createUser({
    fullName: 'Employee With Development Access',
    phone: '+79990000217',
    email: 'employee-development-access@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['development'],
  });

  assert.equal(permissionsFor(admin).canViewDevelopment, true);
  assert.equal(permissionsFor(admin).canCreateDevelopmentProposals, true);
  assert.equal(permissionsFor(admin).canManageDevelopment, false);
  assert.equal(permissionsFor(employee).canViewDevelopment, false);
  assert.equal(permissionsFor(employeeWithDevelopment).canViewDevelopment, true);
  assert.equal(permissionsFor(employeeWithDevelopment).canCreateDevelopmentProposals, true);

  const proposal = store.createDevelopmentProposal(admin, {
    title: 'Добавить быстрый фильтр',
    description: 'Нужен быстрый фильтр по статусу для списка предложений.',
  });

  assert.equal(proposal.status, 'new');
  assert.equal(proposal.canDelete, true);
  assert.equal(store.listDevelopmentProposals(admin).length, 1);
  assert.equal(store.listDevelopmentProposals(otherAdmin).length, 0);
  assert.equal(store.listDevelopmentProposals(owner).length, 1);
  assert.throws(
    () => store.createDevelopmentProposal(employee, {
      title: 'Нельзя',
      description: 'Сотрудник не должен создавать предложения в разделе разработки.',
    }),
    (error) => error instanceof ApiError && error.status === 403,
  );
  const employeeProposal = store.createDevelopmentProposal(employeeWithDevelopment, {
    title: 'Employee idea',
    description: 'Employee can submit proposals after Development access is enabled.',
  });
  assert.equal(employeeProposal.status, 'new');
  assert.equal(employeeProposal.canDelete, false);
  assert.equal(store.listDevelopmentProposals(employeeWithDevelopment).length, 1);
  assert.equal(store.listDevelopmentProposals(otherAdmin).length, 0);
  assert.equal(store.listDevelopmentProposals(owner).length, 2);
  assert.throws(
    () => store.updateDevelopmentProposal(admin, proposal.id, {
      status: 'implemented',
      ownerComment: '',
      codexTask: '',
    }),
    (error) => error instanceof ApiError && error.status === 403,
  );

  const reviewed = store.updateDevelopmentProposal(owner, proposal.id, {
    status: 'in_work',
    ownerComment: 'Берем в работу.',
    codexTask: 'Сделать фильтр по статусу в разделе Разработка.',
  });

  assert.equal(reviewed.status, 'in_work');
  assert.equal(reviewed.statusLabel, 'В работе');
  assert.equal(reviewed.ownerComment, 'Берем в работу.');
  assert.equal(reviewed.codexTask, 'Сделать фильтр по статусу в разделе Разработка.');
  await assert.rejects(
    () => store.deleteDevelopmentProposal(otherAdmin, proposal.id),
    (error) => error instanceof ApiError && error.status === 403,
  );
  await assert.rejects(
    () => store.deleteDevelopmentProposal(employeeWithDevelopment, employeeProposal.id),
    (error) => error instanceof ApiError && error.status === 403,
  );

  const deletedByAdmin = await store.deleteDevelopmentProposal(admin, proposal.id);
  assert.equal(deletedByAdmin.proposal.id, proposal.id);
  assert.equal(store.listDevelopmentProposals(admin).length, 0);
  assert.equal(store.listDevelopmentProposals(owner).length, 1);

  const deletedByOwner = await store.deleteDevelopmentProposal(owner, employeeProposal.id);
  assert.equal(deletedByOwner.proposal.id, employeeProposal.id);
  assert.equal(store.listDevelopmentProposals(owner).length, 0);
});

test('development proposal attachments keep local fallback when Google Drive is unavailable', async () => {
  const store = createTempStore();
  store.createUser({
    fullName: 'Owner Development Files',
    phone: '+79990000215',
    email: 'owner-development-files@example.com',
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Admin Development Files',
    phone: '+79990000216',
    email: 'admin-development-files@example.com',
    password: 'AdminPass123',
    role: 'admin',
  });
  const proposal = store.createDevelopmentProposal(admin, {
    title: 'Приложить пример',
    description: 'Нужно приложить текстовый файл к предложению.',
  });
  const driveEnvKeys = [
    'GOOGLE_DRIVE_ACCESS_TOKEN',
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_BASE64',
    'GOOGLE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_SERVICE_ACCOUNT_BASE64',
    'GOOGLE_DRIVE_CLIENT_ID',
    'GOOGLE_DRIVE_CLIENT_SECRET',
    'GOOGLE_DRIVE_REFRESH_TOKEN',
    'GOOGLE_DRIVE_DEVELOPMENT_FOLDER_ID',
  ];
  const previousDriveEnv = Object.fromEntries(driveEnvKeys.map((key) => [key, process.env[key]]));
  for (const key of driveEnvKeys) {
    delete process.env[key];
  }

  try {
    const added = await store.addDevelopmentAttachment(admin, proposal.id, {
      file: {
        fileName: 'idea.txt',
        dataUrl: `data:text/plain;base64,${Buffer.from('development idea').toString('base64')}`,
      },
    });

    assert.equal(added.attachment.googleDrive.status, 'unavailable');
    assert.equal(added.attachment.localUrl.includes(`/api/development/${proposal.id}/attachments/`), true);
    assert.equal(added.proposal.attachments.length, 1);

    const file = store.getDevelopmentAttachmentFile(admin, proposal.id, added.attachment.id);
    assert.equal(file.mimeType, 'text/plain');
    assert.equal(file.buffer.toString('utf8'), 'development idea');

    const deleted = await store.deleteDevelopmentAttachment(admin, proposal.id, added.attachment.id);
    assert.equal(deleted.googleDriveCleanup.status, 'skipped');
    assert.equal(deleted.proposal.attachments.length, 0);
  } finally {
    for (const key of driveEnvKeys) {
      if (previousDriveEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previousDriveEnv[key];
      }
    }
  }
});

test('tasks can be assigned between employees with file attachments', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Tasks',
    phone: '+79990000231',
    email: 'owner-tasks@example.com',
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Admin Tasks',
    phone: '+79990000232',
    email: 'admin-tasks@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['tasks'],
  });
  const author = store.createUser({
    fullName: 'Author Tasks',
    phone: '+79990000233',
    email: 'author-tasks@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['tasks'],
  });
  const assignee = store.createUser({
    fullName: 'Assignee Tasks',
    phone: '+79990000234',
    email: 'assignee-tasks@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['tasks'],
  });
  const noAccess = store.createUser({
    fullName: 'No Access Tasks',
    phone: '+79990000235',
    email: 'no-access-tasks@example.com',
    password: 'EmployeePass123',
    role: 'employee',
  });

  assert.equal(permissionsFor(author).canViewTasks, true);
  assert.equal(permissionsFor(author).canCreateTasks, true);
  assert.equal(permissionsFor(noAccess).canViewTasks, false);
  assert.equal(permissionsFor(admin).canManageTasks, true);

  const driveEnvKeys = [
    'GOOGLE_DRIVE_ACCESS_TOKEN',
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_BASE64',
    'GOOGLE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_SERVICE_ACCOUNT_BASE64',
    'GOOGLE_DRIVE_CLIENT_ID',
    'GOOGLE_DRIVE_CLIENT_SECRET',
    'GOOGLE_DRIVE_REFRESH_TOKEN',
    'GOOGLE_DRIVE_TASKS_FOLDER_ID',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_FROM',
  ];
  const previousDriveEnv = Object.fromEntries(driveEnvKeys.map((key) => [key, process.env[key]]));
  for (const key of driveEnvKeys) {
    delete process.env[key];
  }

  try {
    const task = await store.createTask(author, {
      title: 'Prepare shop report',
      assigneeId: assignee.id,
      priority: 'urgent',
      deadline: '2026-08-30',
      description: 'Collect photos and comments for the shop report.',
      attachments: [{
        fileName: 'task.txt',
        dataUrl: `data:text/plain;base64,${Buffer.from('task attachment').toString('base64')}`,
      }],
    });

    assert.equal(task.priority, 'urgent');
    assert.equal(task.assigneeName, assignee.fullName);
    assert.equal(task.attachments.length, 1);
    assert.equal(task.attachments[0].googleDrive.status, 'unavailable');
    assert.equal(task.attachments[0].localUrl.includes(`/api/tasks/${task.id}/attachments/`), true);
    assert.equal(task.emailDelivery.status, 'outbox');
    assert.equal(task.emailDelivery.sourceUnavailable, true);
    const outboxFile = path.isAbsolute(task.emailDelivery.outboxPath)
      ? task.emailDelivery.outboxPath
      : path.join(path.dirname(__dirname), task.emailDelivery.outboxPath);
    const outboxText = fs.readFileSync(outboxFile, 'utf8');
    assert.match(outboxText, /assignee-tasks@example\.com/);
    assert.match(outboxText, /Prepare shop report/);
    assert.match(outboxText, /Collect photos and comments for the shop report\./);
    assert.equal(store.listTasks(author).length, 1);
    assert.equal(store.listTasks(assignee).length, 1);
    assert.equal(store.listTasks(admin).length, 1);
    assert.equal(store.listTasks(owner).length, 1);
    assert.throws(
      () => store.listTasks(noAccess),
      (error) => error instanceof ApiError && error.status === 403,
    );
    await assert.rejects(
      () => store.createTask(noAccess, {
        title: 'No access',
        assigneeId: assignee.id,
        priority: 'normal',
        deadline: '2026-08-30',
        description: 'No access user cannot create tasks.',
      }),
      (error) => error instanceof ApiError && error.status === 403,
    );

    const file = store.getTaskAttachmentFile(assignee, task.id, task.attachments[0].id);
    assert.equal(file.mimeType, 'text/plain');
    assert.equal(file.buffer.toString('utf8'), 'task attachment');
  } finally {
    for (const key of driveEnvKeys) {
      if (previousDriveEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previousDriveEnv[key];
      }
    }
  }
});

test('requests can be created by employees and managed by admins', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Requests',
    phone: '+79990000301',
    email: 'owner-requests@example.com',
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Admin Requests',
    phone: '+79990000302',
    email: 'admin-requests@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedPoints: ['moscow_6231'],
  });
  const employee = store.createUser({
    fullName: 'Employee Requests',
    phone: '+79990000303',
    email: 'employee-requests@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedPoints: ['moscow_6231'],
  });
  const otherEmployee = store.createUser({
    fullName: 'Other Employee Requests',
    phone: '+79990000304',
    email: 'other-employee-requests@example.com',
    password: 'EmployeePass123',
    role: 'employee',
  });

  assert.equal(permissionsFor(employee).canViewRequests, true);
  assert.equal(permissionsFor(employee).canCreateRequests, true);
  assert.equal(permissionsFor(otherEmployee).canViewRequests, true);
  assert.equal(permissionsFor(otherEmployee).canCreateRequests, false);
  assert.equal(permissionsFor(admin).canManageRequests, true);
  assert.equal(permissionsFor(owner).canManageRequests, true);

  const request = await store.createRequest(employee, {
    pointId: 'moscow_6231',
    urgency: 'critical',
    type: 'purchase',
    title: 'Need supplies',
    description: 'Please buy supplies for the point.',
    attachments: [{
      fileName: 'request.txt',
      mimeType: 'text/plain',
      size: Buffer.byteLength('request attachment'),
      dataUrl: `data:text/plain;base64,${Buffer.from('request attachment').toString('base64')}`,
    }],
  });

  assert.equal(request.number, 1);
  assert.match(request.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(request.status, 'new');
  assert.equal(request.urgency, 'critical');
  assert.equal(request.type, 'purchase');
  assert.equal(request.attachments.length, 1);
  assert.equal(request.attachments[0].localUrl.includes(`/api/requests/${request.id}/attachments/`), true);

  const file = store.getRequestAttachmentFile(employee, request.id, request.attachments[0].id);
  assert.equal(file.buffer.toString('utf8'), 'request attachment');
  assert.equal(store.listRequests(employee).length, 1);
  assert.equal(store.listRequests(otherEmployee).length, 0);
  assert.equal(store.listRequests(admin).length, 1);
  assert.equal(store.listRequests(owner).length, 1);

  await assert.rejects(
    () => store.createRequest(otherEmployee, {
      pointId: 'moscow_6231',
      urgency: 'normal',
      type: 'suggestion',
      title: 'No point access',
      description: 'This employee cannot create requests for an unavailable point.',
    }),
    (error) => error instanceof ApiError && error.status === 403,
  );
  assert.throws(
    () => store.updateRequest(employee, request.id, { status: 'done' }),
    (error) => error instanceof ApiError && error.status === 403,
  );

  const second = await store.createRequest(employee, {
    pointId: 'moscow_6231',
    urgency: 'normal',
    type: 'suggestion',
    title: 'Improve shelves',
    description: 'Suggestion for shelves.',
  });
  assert.equal(second.number, 2);

  const updated = store.updateRequest(admin, request.id, { status: 'done' });
  assert.equal(updated.status, 'done');
  assert.equal(updated.statusLabel, 'Выполнена');

  const deleted = await store.deleteRequest(admin, request.id);
  assert.equal(deleted.request.id, request.id);
  assert.equal(store.listRequests(admin).length, 1);
  assert.equal(store.listRequests(employee).length, 1);
  assert.equal(store.listRequests(employee)[0].id, second.id);
});

test('email is unique and password is stored as a hash', () => {
  const store = createTempStore();
  store.createUser({
    ...validateRegistration({
      fullName: 'Мария Тест',
      phone: '+79990000003',
      email: 'test@example.com',
    }),
    password: 'PlainPassword123',
  });

  assert.throws(
    () => store.createUser({
      ...validateRegistration({
        fullName: 'Мария Дубль',
        phone: '+79990000004',
        email: 'TEST@example.com',
      }),
      password: 'AnotherPassword123',
    }),
    (error) => error instanceof ApiError && error.status === 409,
  );

  const rawUser = store.listUsers()[0];
  assert.notEqual(rawUser.password.hash, 'PlainPassword123');
  assert.equal(verifyPassword('PlainPassword123', rawUser.password), true);
  assert.equal(verifyPassword('WrongPassword123', rawUser.password), false);
});

test('password email falls back to local outbox when SMTP is unavailable', async () => {
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;

  const store = createTempStore();
  const delivery = await sendPasswordEmail(store, {
    to: 'person@example.com',
    fullName: 'Ольга Почта',
    password: 'MailPass123',
    role: 'employee',
  });

  assert.equal(delivery.status, 'outbox');
  assert.equal(delivery.sourceUnavailable, true);
  assert.match(delivery.reason, /SMTP/);

  const outboxFile = path.isAbsolute(delivery.outboxPath)
    ? delivery.outboxPath
    : path.join(path.dirname(__dirname), delivery.outboxPath);
  assert.equal(fs.existsSync(outboxFile), true);
  assert.match(fs.readFileSync(outboxFile, 'utf8'), /MailPass123/);
});

test('owner can reset employee password without exposing stored passwords', async () => {
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;

  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Password',
    phone: '+79990000121',
    email: 'owner-password-reset@example.com',
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Admin Password',
    phone: '+79990000122',
    email: 'admin-password-reset@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['employees'],
  });
  const employee = store.createUser({
    fullName: 'Employee Password',
    phone: '+79990000123',
    email: 'employee-password-reset@example.com',
    password: 'EmployeePass123',
    role: 'employee',
  });
  const sessionId = store.createSession(employee.id);

  const result = await resetUserPasswordAsOwner(store, owner, employee.id);
  const rawEmployee = store.getUserById(employee.id);

  assert.equal(result.user.id, employee.id);
  assert.equal(result.user.password, undefined);
  assert.equal(result.emailDelivery.status, 'outbox');
  assert.equal(verifyPassword(result.password, rawEmployee.password), true);
  assert.equal(verifyPassword('EmployeePass123', rawEmployee.password), false);
  assert.equal(store.getSession(sessionId), null);
  await assert.rejects(
    () => resetUserPasswordAsOwner(store, admin, employee.id),
    (error) => error instanceof ApiError && error.status === 403,
  );
  await assert.rejects(
    () => resetUserPasswordAsOwner(store, owner, owner.id),
    (error) => error instanceof ApiError && error.status === 403,
  );
});

test('schedule rows use employees from the directory and respect month boundaries', () => {
  const employeeOptions = [{ id: 'u1', fullName: 'Иван Петров' }];
  const rows = validateScheduleRows('2026-02', [{
    employeeId: 'u1',
    advanceCard: '1000,50',
    salaryCard: '2500',
    bonusExtra: '300',
    claims: '100',
    days: {
      1: { rateRub: '12.5', issuedCount: '7' },
      28: { rateRub: '10', issuedCount: '' },
    },
  }], employeeOptions);

  assert.equal(rows[0].employeeId, 'u1');
  assert.equal(rows[0].employeeName, 'Иван Петров');
  assert.equal(rows[0].advanceCard, '1000.5');
  assert.equal(rows[0].salaryCard, '2500');
  assert.equal(rows[0].bonusExtra, '');
  assert.equal(rows[0].claims, '');
  assert.deepEqual(rows[0].days, {
    1: { rateRub: '12.5', issuedCount: '7' },
    28: { rateRub: '10', issuedCount: '' },
  });

  assert.throws(
    () => validateScheduleRows('2026-02', [{
      employeeId: 'u1',
      days: { 30: { rateRub: '10', issuedCount: '1' } },
    }], employeeOptions),
    (error) => error instanceof ApiError && error.status === 400,
  );

  assert.throws(
    () => validateScheduleRows('2026-02', [{
      employeeId: 'u2',
      days: { 1: { rateRub: '10', issuedCount: '1' } },
    }], employeeOptions),
    (error) => error instanceof ApiError && error.status === 403,
  );

  assert.throws(
    () => validateScheduleRows('2026-02', [{
      employeeId: 'u1',
      advanceCard: '-1',
      days: { 1: { rateRub: '10', issuedCount: '1' } },
    }], employeeOptions),
    (error) => error instanceof ApiError && error.status === 400,
  );
});

test('manual advance is optional, strictly positive, and never applies to runners', () => {
  const row = { employeeName: 'Test Employee', days: {} };
  const validate = (manualAdvance) => validateScheduleRows('2026-12', [{ ...row, manualAdvance }])[0].manualAdvance;
  for (const amount of [undefined, '', '  ']) assert.equal(validate(amount), '');
  for (const amount of [0, '0,00', '-123', '1e3', 'no', Infinity, {}, [20], '1,234', '0x10', '10000001']) {
    assert.throws(() => validate(amount), (e) => e.status === 400 && /аванс/i.test(e.message));
  }
  assert.equal(validate('15,01'), '15.01');
  assert.equal(validate(0.01), '0.01');
  assert.equal(validateScheduleRows('2026-12', [{ ...row, rowType: 'runner', manualAdvance: '900' }])[0].manualAdvance, '');
});

test('schedule substitutions use runner rows with hours only', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Runner Schedule',
    phone: '+79990000201',
    email: 'owner-runner-schedule@example.com',
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Employee Main Schedule',
    phone: '+79990000202',
    email: 'employee-main-schedule@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedPoints: ['moscow_6231'],
  });
  const runner = store.createUser({
    fullName: 'Runner Substitute',
    phone: '+79990000203',
    email: 'runner-substitute@example.com',
    password: 'RunnerPass123',
    role: 'runner',
    allowedPoints: ['moscow_6231'],
  });
  store.createUser({
    fullName: 'Runner Other Point',
    phone: '+79990000204',
    email: 'runner-other-point@example.com',
    password: 'RunnerPass123',
    role: 'runner',
    allowedPoints: ['krasnogorsk_466'],
  });

  const initial = store.getSchedule('moscow_6231', '2026-11', owner);
  assert.deepEqual(initial.employeeOptions.map((option) => option.id), [employee.id]);
  assert.deepEqual(initial.runnerOptions.map((option) => option.id), [runner.id]);
  assert.deepEqual(initial.rows.map((row) => row.employeeId), [employee.id]);

  store.saveSchedule(owner, 'moscow_6231', '2026-11', [{
    employeeId: employee.id,
    days: { 1: { rateRub: '1000', issuedCount: '8' } },
  }, {
    employeeId: runner.id,
    rowType: 'runner',
    advanceCard: '999',
    days: {
      1: { runnerHours: '5.5', rateRub: '1000', issuedCount: '2' },
      2: { runnerHours: '' },
    },
  }]);

  const ownerView = store.getSchedule('moscow_6231', '2026-11', owner);
  const runnerRow = ownerView.rows.find((row) => row.employeeId === runner.id);
  assert.equal(runnerRow.rowType, 'runner');
  assert.deepEqual(runnerRow.days, { 1: { runnerHours: '5.5' } });
  assert.equal(runnerRow.advanceCard, '');
  assert.equal(runnerRow.bonusExtra, '');
  assert.equal(ownerView.summaryRows.some((row) => row.employeeId === runner.id), false);

  const employeeView = store.getSchedule('moscow_6231', '2026-11', employee);
  assert.equal(employeeView.rows.some((row) => row.employeeId === runner.id), true);
  assert.deepEqual(employeeView.summaryRows.map((row) => row.employeeId), [employee.id]);

  store.saveSchedule(runner, 'moscow_6231', '2026-11', [{
    employeeId: runner.id,
    rowType: 'runner',
    days: { 3: { runnerHours: '7' } },
  }]);

  const saved = store.getSchedule('moscow_6231', '2026-11', owner);
  const savedRunnerRow = saved.rows.find((row) => row.employeeId === runner.id);
  const savedEmployeeRow = saved.rows.find((row) => row.employeeId === employee.id);
  assert.deepEqual(savedRunnerRow.days, { 3: { runnerHours: '7' } });
  assert.equal(savedEmployeeRow.days['1'].rateRub, '1000');
});

for (const mode of ['local', 'supabase']) test(`${mode}: saved archived schedule rows do not block advances or become new employee options`, async (t) => {
  const local = createTempStore();
  t.after(() => fs.rmSync(local.dataDir, { recursive: true, force: true }));
  const create = (name, role = 'employee') => local.createUser({ fullName: `${name} Test`, role,
    phone: `+7999000${String(local.listUsers().length).padStart(4, '0')}`, email: `${name}@example.com`,
    password: 'TestPass123!', allowedSections: ['schedule'],
    allowedPoints: role === 'owner' ? [] : ['moscow_6231', 'krasnogorsk_466'], unofficialSalary: role === 'admin' ? '1' : '' });
  const owner = create('Owner', 'owner'), admin = create('Admin', 'admin');
  const active = create('Active'), archived = create('Archived'), runner = create('Runner', 'runner');
  const neverScheduled = create('NeverScheduled');
  const store = mode === 'local' ? local : Object.assign(Object.create(SupabaseStore.prototype), {
    listUsers: async () => local.listUsers(), loadJson: async (...args) => local.loadJson(...args),
    saveJson: async (...args) => local.saveJson(...args), audit: async (...args) => local.audit(...args),
  });
  const pointId = 'moscow_6231', month = '2026-10';
  await store.saveSchedule(owner, pointId, month, [
    { employeeId: active.id, days: { 1: { rateRub: '1000', issuedCount: '25' } } },
    { employeeId: archived.id, advanceCard: '50', salaryCard: '100', days: { 2: { rateRub: '1200', issuedCount: '30' } } },
    { employeeId: runner.id, rowType: 'runner', days: { 3: { runnerHours: '5' } } },
  ], [neverScheduled.id]);
  for (const user of [archived, runner, neverScheduled]) await archiveUserInStore(local, owner, user.id, true);

  for (const actor of [owner, admin]) {
    const before = await store.getSchedule(pointId, month, actor);
    assert.equal(before.employeeOptions.some((u) => u.id === archived.id), false);
    assert.equal(before.runnerOptions.some((u) => u.id === runner.id), false);
    const retained = before.rows.filter((r) => [archived.id, runner.id].includes(r.employeeId));
    const rows = before.rows.map((r) => r.employeeId === active.id ? { ...r, advanceCard: '15486', manualAdvance: '500,55' } : r);
    await store.saveSchedule(actor, pointId, month, rows, before.removedEmployeeIds);
    const reloaded = await store.getSchedule(pointId, month, actor);
    assert.equal(reloaded.rows.find((r) => r.employeeId === active.id).advanceCard, '15486');
    assert.equal(reloaded.summaryRows.find((r) => r.employeeId === active.id).manualAdvance, '500.55');
    const oldClient = reloaded.rows.map(({ manualAdvance, ...row }) => row);
    await store.saveSchedule(actor, pointId, month, oldClient, reloaded.removedEmployeeIds);
    assert.equal((await store.getSchedule(pointId, month, actor)).rows.find((row) => row.employeeId === active.id).manualAdvance, '500.55');
    assert.deepEqual(reloaded.rows.filter((r) => [archived.id, runner.id].includes(r.employeeId)), retained);
    assert.equal(Boolean(local.getUserById(archived.id).archivedAt), true);
    assert.equal(reloaded.employeeOptions.some((u) => u.id === archived.id), false);
    assert.equal(reloaded.runnerOptions.some((u) => u.id === runner.id), false);
    assert.equal(new Store(local.dataDir).getSchedule(pointId, month, actor).rows.find((r) => r.employeeId === active.id).advanceCard, '15486');

    for (const [point, period, employeeId] of [
      [pointId, '2026-11', archived.id], ['krasnogorsk_466', month, archived.id],
      [pointId, month, neverScheduled.id], [pointId, month, 'forged-employee'],
    ]) {
      await assert.rejects(async () => store.saveSchedule(actor, point, period, [{ employeeId, employeeName: 'Archived', days: {} }]),
        (error) => error instanceof ApiError && error.status === 403);
    }
  }
  await assert.rejects(async () => store.saveSchedule(active, pointId, month, [{ employeeId: archived.id, advanceCard: '999', days: {} }]),
    (error) => error instanceof ApiError && error.status === 403);
  const saved = await store.getSchedule(pointId, month, owner);
  await store.saveSchedule(owner, pointId, month, saved.rows.filter((r) => r.employeeId !== archived.id), [archived.id]);
  await assert.rejects(async () => store.saveSchedule(owner, pointId, month, [{ employeeId: archived.id, days: {} }]),
    (error) => error instanceof ApiError && error.status === 403);
});

test('employee can save only own schedule row without overwriting others', () => {
  const store = createTempStore();
  const owner = store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000011',
      email: 'owner-schedule@example.com',
    }),
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    ...validateRegistration({
      fullName: 'Иван Сотрудник',
      phone: '+79990000012',
      email: 'employee-schedule@example.com',
    }),
    password: 'EmployeePass123',
    allowedSections: ['schedule'],
    allowedPoints: ['moscow_6231'],
  });
  const coworker = store.createUser({
    fullName: 'Second Schedule Employee',
    phone: '+79990000013',
    email: 'second-schedule@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['schedule'],
    allowedPoints: ['moscow_6231'],
  });

  store.saveSchedule(owner, 'moscow_6231', '2026-06', [{
    employeeId: coworker.id,
    advanceCard: '100',
    salaryCard: '200',
    bonusExtra: '10',
    claims: '5',
    days: { 1: { rateRub: '15', issuedCount: '3' } },
  }, {
    employeeId: employee.id,
    advanceCard: '50',
    salaryCard: '75',
    bonusExtra: '15',
    claims: '7',
    days: { 1: { rateRub: '10', issuedCount: '2' } },
  }]);

  const employeePointView = store.getSchedule('moscow_6231', '2026-06', employee);
  assert.deepEqual(
    employeePointView.rows.map((row) => row.employeeId).sort(),
    [coworker.id, employee.id].sort(),
  );
  assert.deepEqual(employeePointView.summaryRows.map((row) => row.employeeId), [employee.id]);
  assert.deepEqual(employeePointView.employeeOptions.map((option) => option.id), [employee.id]);
  const visibleCoworkerRow = employeePointView.rows.find((row) => row.employeeId === coworker.id);
  assert.equal(visibleCoworkerRow.days['1'].rateRub, '15');
  assert.equal(visibleCoworkerRow.advanceCard, '');
  assert.equal(visibleCoworkerRow.salaryCard, '');
  assert.equal(visibleCoworkerRow.bonusExtra, '');

  assert.throws(
    () => store.saveSchedule(employee, 'moscow_6231', '2026-06', [{
      employeeId: coworker.id,
      days: { 2: { rateRub: '20', issuedCount: '5' } },
    }]),
    (error) => error instanceof ApiError && error.status === 403,
  );

  store.saveSchedule(employee, 'moscow_6231', '2026-06', [{
    employeeId: employee.id,
    advanceCard: '60',
    salaryCard: '90',
    bonusExtra: '20',
    claims: '8',
    days: { 2: { rateRub: '11', issuedCount: '4' } },
  }]);

  const ownerView = store.getSchedule('moscow_6231', '2026-06', owner);
  const coworkerRow = ownerView.rows.find((row) => row.employeeId === coworker.id);
  const employeeRow = ownerView.rows.find((row) => row.employeeId === employee.id);

  assert.equal(coworkerRow.days['1'].rateRub, '15');
  assert.equal(employeeRow.days['2'].issuedCount, '4');
  assert.equal(employeeRow.advanceCard, '50');
  assert.equal(employeeRow.salaryCard, '75');
  assert.equal(employeeRow.bonusExtra, '');
  assert.equal(employeeRow.claims, '');
});

test('employee schedule view hides and preserves financial summary fields', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Finance Schedule',
    phone: '+79990000151',
    email: 'owner-finance-schedule@example.com',
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Employee Finance Hidden',
    phone: '+79990000152',
    email: 'employee-finance-hidden@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['schedule'],
    allowedPoints: ['moscow_6231'],
    premiumHistory: [
      { active: true, amount: '5000', startDate: '2026-06-01' },
    ],
  });

  store.saveSchedule(owner, 'moscow_6231', '2026-06', [{
    employeeId: employee.id,
    advanceCard: '100',
    salaryCard: '200',
    manualAdvance: '350',
    days: { 1: { rateRub: '10', issuedCount: '2' } },
  }]);

  const employeeView = store.getSchedule('moscow_6231', '2026-06', employee);
  const hiddenRow = employeeView.rows.find((row) => row.employeeId === employee.id);

  assert.equal(permissionsFor(employee).canViewScheduleFinancials, false);
  assert.equal(hiddenRow.advanceCard, '');
  assert.equal(hiddenRow.salaryCard, '');
  assert.equal(hiddenRow.manualAdvance, '');
  assert.equal(employeeView.summaryRows[0].manualAdvance, '');
  assert.equal(employeeView.summaryRows[0].personalSalaryTotal, 4460);
  assert.equal(hiddenRow.bonusExtra, '');
  assert.equal(hiddenRow.premiumActive, false);
  assert.equal(employeeView.employeeOptions[0].premium.active, false);

  store.saveSchedule(employee, 'moscow_6231', '2026-06', [{
    employeeId: employee.id,
    advanceCard: '999',
    salaryCard: '888',
    manualAdvance: '777',
    bonusExtra: '777',
    days: { 2: { rateRub: '11', issuedCount: '3' } },
  }]);

  const ownerView = store.getSchedule('moscow_6231', '2026-06', owner);
  const ownerRow = ownerView.rows.find((row) => row.employeeId === employee.id);

  assert.equal(permissionsFor(owner).canViewScheduleFinancials, true);
  assert.equal(ownerRow.advanceCard, '100');
  assert.equal(ownerRow.salaryCard, '200');
  assert.equal(ownerRow.manualAdvance, '350');
  assert.equal(ownerRow.bonusExtra, '5000');
  assert.equal(ownerRow.days['2'].issuedCount, '3');
});

test('assigned retail point grants employee schedule access without section flag', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Point Schedule',
    phone: '+79990000141',
    email: 'owner-point-schedule@example.com',
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Maxim Tokarev',
    phone: '+79990000142',
    email: 'tokarev-schedule@example.com',
    password: 'EmployeePass123',
    role: 'employee',
  });
  const point = store.createRetailPoint(owner, {
    name: 'MOSCOW_5863',
  });

  store.updateUser(owner, employee.id, {
    ...employee,
    allowedPoints: [point.id],
  });
  const assignedEmployee = store.getUserById(employee.id);
  const permissions = permissionsFor(assignedEmployee);

  assert.deepEqual(assignedEmployee.allowedSections, []);
  assert.equal(permissions.canViewSchedule, true);
  assert.equal(permissions.canEditSchedule, true);
  assert.deepEqual(permissions.allowedPoints, [point.id]);

  const employeeView = store.getSchedule(point.id, '2026-07', assignedEmployee);
  assert.equal(employeeView.rows.length, 1);
  assert.equal(employeeView.rows[0].employeeId, employee.id);

  store.saveSchedule(assignedEmployee, point.id, '2026-07', [{
    employeeId: employee.id,
    days: { 1: { rateRub: '1000', issuedCount: '10' } },
  }]);

  const ownerView = store.getSchedule(point.id, '2026-07', owner);
  const savedRow = ownerView.rows.find((row) => row.employeeId === employee.id);
  assert.equal(savedRow.days['1'].rateRub, '1000');
  assert.equal(savedRow.days['1'].issuedCount, '10');
});

test('admin can access every schedule without changing assigned payroll points', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Admin Schedule',
    phone: '+79990000151',
    email: 'owner-admin-schedule@example.com',
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Admin Schedule',
    phone: '+79990000152',
    email: 'admin-schedule@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['schedule'],
    allowedPoints: ['moscow_6231'],
    unofficialSalary: '50000',
  });
  const krasnogorskEmployee = store.createUser({
    fullName: 'Krasnogorsk Schedule Employee',
    phone: '+79990000153',
    email: 'krasnogorsk-schedule-admin@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedPoints: ['krasnogorsk_466'],
  });

  const permissions = permissionsFor(admin);
  assert.equal(permissions.canViewSchedule, true);
  assert.equal(permissions.canEditSchedule, true);
  assert.deepEqual(permissions.allowedPoints, ['moscow_6231']);

  const adminView = store.getSchedule('krasnogorsk_466', '2026-07', admin);
  assert.deepEqual(adminView.employeeOptions.map((employee) => employee.id), [krasnogorskEmployee.id]);
  assert.deepEqual(adminView.rows.map((row) => row.employeeId), [krasnogorskEmployee.id]);

  store.saveSchedule(admin, 'krasnogorsk_466', '2026-07', [{
    employeeId: krasnogorskEmployee.id,
    days: { 1: { rateRub: '1000', issuedCount: '10' } },
  }]);

  const ownerView = store.getSchedule('krasnogorsk_466', '2026-07', owner);
  const savedRow = ownerView.rows.find((row) => row.employeeId === krasnogorskEmployee.id);
  assert.equal(savedRow.days['1'].rateRub, '1000');
  assert.equal(savedRow.days['1'].issuedCount, '10');

  const adminPayroll = buildAdminPayrollReport(store.listUsers(), { adminPayroll: {} }, '2026-07');
  assert.equal(adminPayroll.rows.length, 1);
  assert.equal(adminPayroll.rows[0].pointsCount, 1);
  assert.equal(adminPayroll.rows[0].bonusPoints, '3000');
});

test('schedule defaults include only employees assigned to the selected point', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Schedule Defaults',
    phone: '+79990000191',
    email: 'owner-schedule-defaults@example.com',
    password: 'OwnerPass123',
  });
  const moscowEmployee = store.createUser({
    fullName: 'Moscow Employee',
    phone: '+79990000192',
    email: 'moscow-defaults@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedPoints: ['moscow_6231'],
  });
  const krasnogorskEmployee = store.createUser({
    fullName: 'Krasnogorsk Employee',
    phone: '+79990000193',
    email: 'krasnogorsk-defaults@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedPoints: ['krasnogorsk_466'],
  });
  const unassignedEmployee = store.createUser({
    fullName: 'Unassigned Employee',
    phone: '+79990000194',
    email: 'unassigned-defaults@example.com',
    password: 'EmployeePass123',
    role: 'employee',
  });

  const moscow = store.getSchedule('moscow_6231', '2026-09', owner);
  assert.deepEqual(moscow.rows.map((row) => row.employeeId), [moscowEmployee.id]);
  assert.deepEqual(moscow.employeeOptions.map((employee) => employee.id), [moscowEmployee.id]);

  const krasnogorsk = store.getSchedule('krasnogorsk_466', '2026-09', owner);
  assert.deepEqual(krasnogorsk.rows.map((row) => row.employeeId), [krasnogorskEmployee.id]);
  assert.deepEqual(krasnogorsk.employeeOptions.map((employee) => employee.id), [krasnogorskEmployee.id]);
  assert.equal(moscow.rows.some((row) => row.employeeId === owner.id), false);
  assert.equal(moscow.rows.some((row) => row.employeeId === unassignedEmployee.id), false);

  store.saveJson('schedules.json', {
    'moscow_6231:2026-10': {
      pointId: 'moscow_6231',
      month: '2026-10',
      rows: [
        { employeeId: moscowEmployee.id, days: {} },
        { employeeId: krasnogorskEmployee.id, days: {} },
        { employeeId: unassignedEmployee.id, days: {} },
      ],
      removedEmployeeIds: [],
      updatedAt: new Date().toISOString(),
      updatedBy: owner.id,
    },
  });
  const cleaned = store.getSchedule('moscow_6231', '2026-10', owner);
  assert.deepEqual(cleaned.rows.map((row) => row.employeeId), [moscowEmployee.id]);
});

test('schedule keeps removed employee rows after save', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Schedule',
    phone: '+79990000111',
    email: 'owner-remove-schedule@example.com',
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Employee Removed',
    phone: '+79990000112',
    email: 'employee-remove-schedule@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['schedule'],
    allowedPoints: ['moscow_6231'],
  });

  const initial = store.getSchedule('moscow_6231', '2026-06', owner);
  assert.equal(initial.rows.some((row) => row.employeeId === employee.id), true);

  const rowsWithoutEmployee = initial.rows.filter((row) => row.employeeId !== employee.id);
  store.saveSchedule(owner, 'moscow_6231', '2026-06', rowsWithoutEmployee, [employee.id]);

  const afterRemove = store.getSchedule('moscow_6231', '2026-06', owner);
  assert.equal(afterRemove.rows.some((row) => row.employeeId === employee.id), false);
  assert.equal(afterRemove.removedEmployeeIds.includes(employee.id), true);

  store.saveSchedule(owner, 'moscow_6231', '2026-06', [
    ...afterRemove.rows,
    {
      employeeId: employee.id,
      days: { 1: { rateRub: '10', issuedCount: '1' } },
    },
  ], afterRemove.removedEmployeeIds);

  const afterRestore = store.getSchedule('moscow_6231', '2026-06', owner);
  assert.equal(afterRestore.rows.some((row) => row.employeeId === employee.id), true);
  assert.equal(afterRestore.removedEmployeeIds.includes(employee.id), false);
});

test('claims are visible by point access and withheld amounts are applied to their own point', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000081',
      email: 'owner-claims@example.com',
    }),
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Иван Претензия',
    phone: '+79990000082',
    email: 'claims-employee@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['schedule', 'claims'],
    allowedPoints: ['moscow_6231', 'krasnogorsk_466'],
  });
  store.saveCompanies([
    {
      id: 'company_claims_marketplace',
      name: 'ООО Маркетплейс',
      shortName: 'Маркетплейс',
      pointIds: ['moscow_6231', 'krasnogorsk_466'],
    },
  ]);

  store.saveSchedule(owner, 'moscow_6231', '2026-06', [{
    employeeId: employee.id,
    claims: '999',
    days: {
      1: { rateRub: '10', issuedCount: '1' },
      2: { rateRub: '10', issuedCount: '' },
      3: { rateRub: '', issuedCount: '2' },
    },
  }]);
  store.saveSchedule(owner, 'krasnogorsk_466', '2026-06', [{
    employeeId: employee.id,
    claims: '999',
    days: {
      1: { rateRub: '10', issuedCount: '1' },
    },
  }]);

  const beforeClaim = store.getSchedule('moscow_6231', '2026-06', owner)
    .rows.find((row) => row.employeeId === employee.id);
  assert.equal(beforeClaim.claims, '');

  const firstClaim = await store.createClaim(owner, {
    date: '2026-05-10',
    amount: '1200',
    pointId: 'krasnogorsk_466',
    claimNumber: 'CL-001',
    company: 'Маркетплейс',
    status: 'withheld',
    resolutionDate: '2026-06-10',
    guiltyEmployeeId: employee.id,
    comment: 'Недостача',
  });
  await store.createClaim(owner, {
    date: '2026-06-20',
    amount: '300',
    pointId: 'moscow_6231',
    claimNumber: 'CL-002',
    company: 'Маркетплейс',
    status: 'withheld',
    resolutionDate: '2026-06-20',
    guiltyEmployeeId: employee.id,
    comment: 'Повторная претензия',
  });
  await store.createClaim(owner, {
    date: '2026-06-21',
    amount: '900',
    pointId: 'moscow_6231',
    claimNumber: 'CL-003',
    company: 'Маркетплейс',
    status: 'new',
    guiltyEmployeeId: employee.id,
    comment: 'Еще рассматривается',
  });
  await store.createClaim(owner, {
    date: '2026-06-22',
    amount: '700',
    pointId: 'moscow_6231',
    claimNumber: 'CL-004',
    company: 'Маркетплейс',
    status: 'withheld',
    resolutionDate: '2026-07-01',
    guiltyEmployeeId: employee.id,
    comment: 'Удержание в следующем месяце',
  });
  await store.createClaim(owner, {
    date: '2026-06-23',
    amount: '888',
    pointId: 'moscow_6231',
    claimNumber: 'CL-005',
    company: 'Маркетплейс',
    status: 'annulled',
    resolutionDate: '2026-06-23',
    guiltyEmployeeId: employee.id,
    comment: 'Аннулирована',
  });
  await assert.rejects(
    () => store.createClaim(owner, {
      date: '2026-06-24',
      amount: '100',
      pointId: 'moscow_6231',
      claimNumber: 'CL-006',
      company: 'Маркетплейс',
      status: 'withheld',
      guiltyEmployeeId: employee.id,
    }),
    (error) => error instanceof ApiError && error.status === 400 && /дату удержания/i.test(error.message),
  );
  await assert.rejects(
    () => store.createClaim(owner, {
      date: '2026-06-25',
      amount: '100',
      pointId: 'moscow_6231',
      claimNumber: 'CL-007',
      company: 'Неизвестная',
      status: 'new',
      guiltyEmployeeId: employee.id,
    }),
    (error) => error instanceof ApiError && error.status === 400 && /справочника/i.test(error.message),
  );

  assert.equal(firstClaim.resolutionDate, '2026-06-10');
  assert.equal(firstClaim.company, 'Маркетплейс');
  assert.equal(store.listClaims(owner).length, 5);
  const employeeClaims = store.listClaims(employee);
  assert.equal(employeeClaims.length, 5);
  assert.equal(employeeClaims.every((claim) => claim.company === ''), true);

  const moscow = store.getSchedule('moscow_6231', '2026-06', owner)
    .rows.find((row) => row.employeeId === employee.id);
  const krasnogorsk = store.getSchedule('krasnogorsk_466', '2026-06', owner)
    .rows.find((row) => row.employeeId === employee.id);
  assert.equal(moscow.claims, '300');
  assert.equal(moscow.claimAssignedPointId, 'moscow_6231');
  assert.equal(krasnogorsk.claims, '1200');
  assert.equal(krasnogorsk.claimAssignedPointId, 'krasnogorsk_466');

  await store.deleteClaim(owner, firstClaim.id);
  const afterDelete = store.getSchedule('krasnogorsk_466', '2026-06', owner)
    .rows.find((row) => row.employeeId === employee.id);
  assert.equal(afterDelete.claims, '0');
});

test('employee premium applies by month and preserves historical values', () => {
  const store = createTempStore();
  const owner = store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000041',
      email: 'owner-premium@example.com',
    }),
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Иван Премия',
    phone: '+79990000042',
    email: 'premium@example.com',
    password: 'PremiumPass123',
    role: 'employee',
    allowedSections: ['schedule'],
    allowedPoints: ['moscow_6231'],
    premiumEnabled: true,
    premiumAmount: '5000',
    premiumStartDate: '2026-06-01',
  });

  const june = store.getSchedule('moscow_6231', '2026-06', owner);
  const juneRow = june.rows.find((row) => row.employeeId === employee.id);
  assert.equal(juneRow.bonusExtra, '5000');
  assert.equal(juneRow.premiumActive, true);

  store.updateUser(owner, employee.id, {
    fullName: employee.fullName,
    phone: employee.phone,
    email: employee.email,
    position: employee.position,
    hireDate: employee.hireDate,
    officialEmployment: employee.officialEmployment,
    role: employee.role,
    allowedSections: employee.allowedSections,
    allowedPoints: employee.allowedPoints,
    premiumHistory: [
      { active: true, amount: '5000', startDate: '2026-06-01' },
      { active: true, amount: '7000', startDate: '2026-07-01' },
    ],
  });

  const juneAfterChange = store.getSchedule('moscow_6231', '2026-06', owner);
  const july = store.getSchedule('moscow_6231', '2026-07', owner);
  assert.equal(juneAfterChange.rows.find((row) => row.employeeId === employee.id).bonusExtra, '5000');
  assert.equal(july.rows.find((row) => row.employeeId === employee.id).bonusExtra, '7000');

  const updatedEmployee = store.getUserById(employee.id);
  store.updateUser(owner, employee.id, {
    fullName: updatedEmployee.fullName,
    phone: updatedEmployee.phone,
    email: updatedEmployee.email,
    position: updatedEmployee.position,
    hireDate: updatedEmployee.hireDate,
    officialEmployment: updatedEmployee.officialEmployment,
    role: updatedEmployee.role,
    allowedSections: updatedEmployee.allowedSections,
    allowedPoints: updatedEmployee.allowedPoints,
    premiumHistory: [
      { active: true, amount: '5000', startDate: '2026-06-01' },
      { active: true, amount: '7000', startDate: '2026-07-01' },
      { active: false, amount: '', startDate: '2026-08-01' },
    ],
  });

  const august = store.getSchedule('moscow_6231', '2026-08', owner);
  const augustRow = august.rows.find((row) => row.employeeId === employee.id);
  assert.equal(augustRow.bonusExtra, '');
  assert.equal(augustRow.premiumActive, false);
});

test('employee premium is assigned to the point with the most worked days', () => {
  const store = createTempStore();
  const owner = store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000043',
      email: 'owner-premium-points@example.com',
    }),
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Иван Точки',
    phone: '+79990000044',
    email: 'premium-points@example.com',
    password: 'PremiumPass123',
    role: 'employee',
    allowedSections: ['schedule'],
    allowedPoints: ['moscow_6231', 'krasnogorsk_466'],
    premiumEnabled: true,
    premiumAmount: '5000',
    premiumStartDate: '2026-06-01',
  });

  store.saveSchedule(owner, 'moscow_6231', '2026-06', [{
    employeeId: employee.id,
    days: {
      1: { rateRub: '1000', issuedCount: '1' },
      2: { rateRub: '1000', issuedCount: '1' },
    },
  }]);
  store.saveSchedule(owner, 'krasnogorsk_466', '2026-06', [{
    employeeId: employee.id,
    days: {
      1: { rateRub: '1000', issuedCount: '1' },
    },
  }]);

  let moscow = store.getSchedule('moscow_6231', '2026-06', owner);
  let krasnogorsk = store.getSchedule('krasnogorsk_466', '2026-06', owner);
  assert.equal(moscow.rows.find((row) => row.employeeId === employee.id).bonusExtra, '5000');
  assert.equal(krasnogorsk.rows.find((row) => row.employeeId === employee.id).bonusExtra, '0');

  store.saveSchedule(owner, 'krasnogorsk_466', '2026-06', [{
    employeeId: employee.id,
    days: {
      1: { rateRub: '1000', issuedCount: '1' },
      2: { rateRub: '1000', issuedCount: '1' },
      3: { rateRub: '1000', issuedCount: '1' },
    },
  }]);

  moscow = store.getSchedule('moscow_6231', '2026-06', owner);
  krasnogorsk = store.getSchedule('krasnogorsk_466', '2026-06', owner);
  assert.equal(moscow.rows.find((row) => row.employeeId === employee.id).bonusExtra, '0');
  assert.equal(krasnogorsk.rows.find((row) => row.employeeId === employee.id).bonusExtra, '5000');
});

for (const mode of ['local', 'supabase']) test(`${mode}: repair addresses come from current point cards without exposing other card data`, async (t) => {
  const local = createTempStore();
  t.after(() => fs.rmSync(local.dataDir, { recursive: true, force: true }));
  const owner = local.createUser({ fullName: 'Owner Test', role: 'owner', phone: '+79990000201', email: 'owner-address@example.com', password: 'TestPass123!' });
  const installer = local.createUser({ fullName: 'Installer Test', role: 'installer', phone: '+79990000202', email: 'installer-address@example.com', password: 'TestPass123!',
    allowedSections: ['repairs'], allowedPoints: ['moscow_6231'], unofficialSalary: '1' });
  const point = { id: 'moscow_6231', name: 'МОСКВА_6231', address: 'Москва, улица Тестовая, дом 10',
    internet: { password: 'private-secret' }, video: { password: 'private-secret' }, landlord: 'private-secret' };
  local.saveJson('retail_points.json', [point]);
  const old = { id: 'old', pointId: point.id, title: 'Existing repair', status: 'new', createdBy: owner.id, createdAt: '2026-08-01T10:00:00.000Z' };
  local.saveJson('repairs.json', [old]);
  const store = mode === 'local' ? local : Object.assign(Object.create(SupabaseStore.prototype), {
    listUsers: async () => local.listUsers(), loadJson: async (...args) => local.loadJson(...args),
    saveJson: async (...args) => local.saveJson(...args), audit: async (...args) => local.audit(...args),
  });
  assert.equal(permissionsFor(installer).canViewRetailPoints, false);
  const list = await store.listRepairs(installer);
  assert.equal(list[0].pointAddress, point.address);
  assert.equal(JSON.stringify(list).includes('private-secret'), false);
  assert.deepEqual(local.loadJson('repairs.json', []), [old]);
  const created = await store.createRepair(installer, { pointId: point.id, title: 'New repair', description: 'Test', pointAddress: 'forged' });
  assert.equal(created.pointAddress, point.address);
  assert.equal(Object.hasOwn(local.loadJson('repairs.json', [])[1], 'pointAddress'), false);
  point.address = 'Москва, новый адрес, дом 20';
  local.saveJson('retail_points.json', [point]);
  assert.equal((await store.listRepairs(installer)).find((row) => row.id === 'old').pointAddress, point.address);
  const updated = await store.updateRepair(installer, 'old', { status: 'in_progress', pointAddress: 'forged' });
  assert.equal(updated.pointAddress, point.address);
  assert.equal(Object.hasOwn(local.loadJson('repairs.json', [])[0], 'pointAddress'), false);
  for (const points of [[{ ...point, address: ' ' }], []]) {
    local.saveJson('retail_points.json', points);
    assert.equal((await store.listRepairs(installer))[0].pointAddress, '');
  }
  const saved = local.loadJson('repairs.json', []);
  const load = store.loadJson.bind(store);
  store.loadJson = (key, fallback) => {
    if (key === 'retail_points.json') throw new ApiError(503, 'Point source unavailable');
    return load(key, fallback);
  };
  await assert.rejects(async () => store.listRepairs(installer), (error) => error.status === 503);
  await assert.rejects(async () => store.updateRepair(installer, 'old', { status: 'done' }), (error) => error.status === 503);
  store.loadJson = load;
  assert.deepEqual(local.loadJson('repairs.json', []), saved);
});

for (const mode of ['local', 'supabase']) test(`${mode}: only repair managers can delete repairs and clean up attachments`, async (t) => {
  const local = createTempStore();
  const create = (name, role, sections = ['repairs']) => local.createUser({ fullName: `${name} Test`, role,
    phone: `+7999000${String(local.listUsers().length).padStart(4, '0')}`, email: `${name}@example.com`, password: 'TestPass123!',
    allowedSections: sections, allowedPoints: sections.length ? ['moscow_6231'] : [], unofficialSalary: '1' });
  const owner = create('Owner', 'owner'), admin = create('Admin', 'admin');
  const deniedActors = ['installer', 'employee', 'runner', 'partner'].map((role) => create(role, role));
  deniedActors.push(create('NoAccess', 'admin', []));
  const attachments = ['first', 'second'].map((id) => ({ id, fileName: `${id}.pdf`, googleDrive: { status: 'uploaded', fileId: id } }));
  attachments.push({ id: 'local', fileName: 'test.jpg', storedFile: { fileName: 'test.jpg', mimeType: 'image/jpeg', base64: Buffer.from('test').toString('base64') } });
  const rows = [
    { id: 'target', pointId: 'krasnogorsk_466', title: 'Old repair', status: 'done', createdAt: '2026-08-01T10:00:00.000Z', createdBy: deniedActors[0].id, attachments },
    { id: 'keep', pointId: 'moscow_6231', title: 'Keep repair', status: 'new', attachments: [] },
  ];
  local.saveJson('repairs.json', rows);
  const store = mode === 'local' ? local : Object.assign(Object.create(SupabaseStore.prototype), {
    listUsers: async () => local.listUsers(), loadJson: async (...args) => local.loadJson(...args),
    saveJson: async (...args) => local.saveJson(...args), audit: async (...args) => local.audit(...args),
  });
  const realFetch = global.fetch, previousToken = process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
  const calls = [];
  let fail = true;
  process.env.GOOGLE_DRIVE_ACCESS_TOKEN = 'test-delete-repairs';
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, options);
    assert.match(String(url), /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/(first|second)\?supportsAllDrives=true$/);
    assert.equal(options.method, 'DELETE');
    assert.equal(options.headers.Authorization, 'Bearer test-delete-repairs');
    calls.push(String(url));
    const status = fail ? (String(url).includes('/second?') ? 503 : 204) : (String(url).includes('/first?') ? 404 : 204);
    return { ok: status === 204, status, json: async () => ({ error: { message: 'Drive unavailable' } }) };
  };
  t.after(() => {
    global.fetch = realFetch;
    if (previousToken === undefined) delete process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
    else process.env.GOOGLE_DRIVE_ACCESS_TOKEN = previousToken;
    fs.rmSync(local.dataDir, { recursive: true, force: true });
  });
  for (const actor of deniedActors) {
    assert.equal(permissionsFor(actor).canDeleteRepairs, false);
    await assert.rejects(() => store.deleteRepair(actor, 'target'), (error) => error.status === 403);
  }
  assert.equal(calls.length, 0);
  assert.equal(permissionsFor(owner).canDeleteRepairs, true);
  assert.equal(permissionsFor(admin).canDeleteRepairs, true);
  await assert.rejects(() => store.deleteRepair(admin, 'target'), (error) => error.status === 503 && error.message.includes('Заявка сохранена'));
  assert.deepEqual(local.loadJson('repairs.json', []), rows);
  fail = false;
  const result = await store.deleteRepair(admin, 'target');
  assert.equal(result.repair.id, 'target');
  assert.deepEqual(result.googleDriveCleanup.map((item) => item.status), ['deleted', 'deleted', 'skipped']);
  assert.deepEqual(new Store(local.dataDir).loadJson('repairs.json', []), [rows[1]]);
  await assert.rejects(() => store.deleteRepair(admin, 'target'), (error) => error.status === 404);
  await assert.rejects(async () => store.getRepairAttachmentFile(admin, 'target', 'local'), (error) => error.status === 404);
  assert.equal(calls.length, 4);

  if (mode === 'local') {
    const server = http.createServer(createRequestHandler(local));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/repairs`;
    const headersFor = (actor) => ({ Cookie: `session=${local.createSession(actor.id)}` });
    for (const actor of deniedActors) {
      assert.equal((await fetch(`${base}/keep`, { method: 'DELETE', headers: headersFor(actor) })).status, 403);
    }
    assert.equal((await fetch(`${base}/keep`, { method: 'DELETE' })).status, 401);
    const headers = headersFor(owner);
    assert.equal((await (await fetch(base, { headers })).json()).canDelete, true);
    assert.equal((await fetch(`${base}/keep`, { method: 'DELETE', headers })).status, 200);
    assert.equal((await (await fetch(base, { headers })).json()).repairs.length, 0);
  } else {
    assert.equal((await store.deleteRepair(owner, 'keep')).repair.id, 'keep');
  }
  assert.deepEqual(local.loadJson('repairs.json', []), []);
  const events = fs.readFileSync(local.path('audit.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.action === 'repair.delete_failed' && event.actorId === admin.id).length, 1);
  assert.equal(events.filter((event) => event.action === 'repair.deleted' && [admin.id, owner.id].includes(event.actorId)).length, 2);
});

for (const mode of ['local', 'supabase']) test(`${mode}: installers can read repairs and update statuses only for assigned points`, async (t) => {
  const local = createTempStore();
  t.after(() => fs.rmSync(local.dataDir, { recursive: true, force: true }));
  const create = (name, role, allowedPoints = ['moscow_6231']) => local.createUser({
    fullName: `${name} Test`, role, allowedPoints, allowedSections: ['repairs'],
    phone: `+7999000${String(local.listUsers().length).padStart(4, '0')}`,
    email: `${name}@example.com`, password: 'TestPass123!', unofficialSalary: '1',
  });
  const owner = create('Owner', 'owner'), admin = create('Admin', 'admin');
  const employee = create('Employee', 'employee');
  const storedFile = { fileName: 'test.pdf', mimeType: 'application/pdf', size: 4, base64: Buffer.from('test').toString('base64') };
  const rows = [
    { id: 'old', pointId: 'moscow_6231', createdBy: owner.id, createdAt: '2026-08-01T10:00:00.000Z', status: 'done' },
    { id: 'new', pointId: 'moscow_6231', createdBy: admin.id, createdAt: '2026-11-01T10:00:00.000Z', status: 'new' },
    { id: 'employee', pointId: 'moscow_6231', createdBy: employee.id, createdAt: '2026-10-01T10:00:00.000Z', status: 'in_progress' },
    { id: 'other-point', pointId: 'krasnogorsk_466', createdBy: owner.id, createdAt: '2026-09-01T10:00:00.000Z', status: 'new' },
  ].map((row) => ({ ...row, title: 'Test repair', description: 'Test description', priority: 'normal',
    attachments: [{ id: 'file', fileName: 'test.pdf', mimeType: 'application/pdf', storedFile }] }));
  local.saveJson('repairs.json', rows);
  // The installer is assigned after these repairs already exist.
  const installer = create('Installer', 'installer');
  const store = mode === 'local' ? local : Object.assign(Object.create(SupabaseStore.prototype), {
    listUsers: async () => local.listUsers(), loadJson: async (...args) => local.loadJson(...args),
    saveJson: async (...args) => local.saveJson(...args), audit: async (...args) => local.audit(...args),
  });
  const ids = async (actor) => (await store.listRepairs(actor)).map((row) => row.id);
  const denied = (action) => assert.rejects(action, (error) => error instanceof ApiError && error.status === 403);
  assert.deepEqual(await ids(installer), ['new', 'employee', 'old']);
  assert.equal((await store.getRepairAttachmentFile(installer, 'old', 'file')).buffer.toString(), 'test');
  await denied(async () => store.getRepairAttachmentFile(installer, 'other-point', 'file'));
  assert.deepEqual(await ids({ ...installer, allowedPoints: ['krasnogorsk_466'] }), ['other-point']);
  assert.deepEqual(await ids({ ...installer, allowedPoints: [] }), []);
  assert.equal(permissionsFor({ ...installer, allowedPoints: [] }).canCreateRepairs, false);
  await denied(async () => store.getRepairAttachmentFile({ ...installer, allowedPoints: [] }, 'old', 'file'));
  await denied(async () => store.listRepairs({ ...installer, allowedSections: [] }));
  await denied(async () => store.getRepairAttachmentFile({ ...installer, allowedSections: [] }, 'old', 'file'));
  assert.equal(permissionsFor(installer).canManageRepairs, true);
  assert.equal(permissionsFor({ ...installer, allowedSections: [] }).canManageRepairs, false);
  for (const role of ['employee', 'partner', 'runner']) {
    assert.deepEqual(await ids({ ...employee, role }), ['employee']);
    await denied(async () => store.getRepairAttachmentFile({ ...employee, role }, 'old', 'file'));
  }
  assert.equal((await ids(owner)).length, 4);
  assert.equal((await ids(admin)).length, 4);
  assert.deepEqual(local.loadJson('repairs.json', []), rows);

  for (const actor of [
    { ...installer, allowedPoints: [] }, { ...installer, allowedSections: [] },
    ...['employee', 'partner', 'runner'].map((role) => ({ ...employee, role })),
  ]) {
    await denied(async () => store.updateRepair(actor, 'employee', { status: 'done' }));
  }
  await denied(async () => store.updateRepair(installer, 'other-point', { status: 'done' }));
  assert.deepEqual(local.loadJson('repairs.json', []), rows);
  for (const status of ['in_progress', 'done', 'canceled', 'new']) {
    const changed = await store.updateRepair(installer, 'old', { status, pointId: 'krasnogorsk_466', title: 'Ignored' });
    assert.equal(changed.status, status);
    assert.equal(changed.updatedBy, installer.id);
    assert.ok(changed.updatedAt);
    assert.equal(changed.pointId, 'moscow_6231');
    assert.equal(changed.title, 'Test repair');
    assert.equal((await store.listRepairs(installer)).find((row) => row.id === 'old').status, status);
  }
  assert.equal(new Store(local.dataDir).loadJson('repairs.json', []).find((row) => row.id === 'old').status, 'new');
  const events = fs.readFileSync(local.path('audit.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.action === 'repair.updated' && event.actorId === installer.id).length, 4);

  if (mode === 'local') {
    const server = http.createServer(createRequestHandler(local));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/repairs`;
    const headers = { Cookie: `session=${local.createSession(installer.id)}`, 'Content-Type': 'application/json' };
    const response = await fetch(base, { headers });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.canManage, true);
    assert.deepEqual(payload.repairs.map((row) => row.id), ['new', 'employee', 'old']);
    const file = await fetch(`${base}/old/attachments/file/file`, { headers });
    assert.equal(file.status, 200);
    assert.equal(await file.text(), 'test');
    assert.equal((await fetch(`${base}/other-point/attachments/file/file`, { headers })).status, 403);
    const update = await fetch(`${base}/old`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'in_progress' }) });
    assert.equal(update.status, 200);
    assert.equal((await update.json()).repair.status, 'in_progress');
    const saved = local.loadJson('repairs.json', []);
    assert.equal(saved.find((row) => row.id === 'old').status, 'in_progress');
    assert.equal((await fetch(`${base}/other-point`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'done' }) })).status, 403);
    assert.equal((await fetch(`${base}/old`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'invalid' }) })).status, 400);
    const employeeHeaders = { ...headers, Cookie: `session=${local.createSession(employee.id)}` };
    assert.equal((await fetch(`${base}/employee`, { method: 'PATCH', headers: employeeHeaders, body: JSON.stringify({ status: 'done' }) })).status, 403);
    assert.deepEqual(local.loadJson('repairs.json', []), saved);
  }
});

test('employee with repair access can create repair requests with attachments', async () => {
  const store = createTempStore();
  store.createUser({
    fullName: 'Owner Repairs',
    phone: '+79990000161',
    email: 'owner-repairs@example.com',
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Employee Repairs',
    phone: '+79990000162',
    email: 'employee-repairs@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['repairs'],
  });
  const admin = store.createUser({
    fullName: 'Admin Repairs',
    phone: '+79990000163',
    email: 'admin-repairs@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['repairs'],
  });
  const driveEnvKeys = [
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_BASE64',
    'GOOGLE_SERVICE_ACCOUNT_BASE64',
    'GOOGLE_DRIVE_ACCESS_TOKEN',
    'GOOGLE_DRIVE_OAUTH_CLIENT_JSON',
    'GOOGLE_DRIVE_OAUTH_CLIENT_BASE64',
    'GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN',
    'GOOGLE_DRIVE_CLIENT_ID',
    'GOOGLE_DRIVE_CLIENT_SECRET',
    'GOOGLE_DRIVE_REFRESH_TOKEN',
  ];
  const previousDriveEnv = Object.fromEntries(driveEnvKeys.map((key) => [key, process.env[key]]));
  for (const key of driveEnvKeys) {
    delete process.env[key];
  }

  try {
    const permissions = permissionsFor(employee);
    assert.equal(permissions.canViewRepairs, true);
    assert.equal(permissions.canCreateRepairs, true);
    assert.equal(permissions.canManageRepairs, false);
    assert.deepEqual(permissions.allowedPoints, []);
    const adminPermissions = permissionsFor(admin);
    assert.equal(adminPermissions.canViewRepairs, true);
    assert.equal(adminPermissions.canCreateRepairs, true);
    assert.equal(adminPermissions.canManageRepairs, true);
    assert.deepEqual(adminPermissions.allowedPoints, []);

    const repair = await store.createRepair(employee, {
      pointId: 'moscow_6231',
      priority: 'high',
      title: 'Broken shelf',
      description: 'Shelf needs repair',
      attachments: [{
        fileName: 'shelf.jpg',
        dataUrl: `data:image/jpeg;base64,${Buffer.from('repair-file').toString('base64')}`,
      }],
    });

    assert.equal(repair.createdBy, employee.id);
    assert.equal(repair.attachments.length, 1);
    assert.equal(repair.attachments[0].googleDrive.status, 'unavailable');
    assert.equal(repair.attachments[0].localUrl.includes(`/api/repairs/${repair.id}/attachments/`), true);

    const file = store.getRepairAttachmentFile(employee, repair.id, repair.attachments[0].id);
    assert.equal(file.fileName.endsWith('.jpg'), true);
    assert.equal(file.buffer.toString(), 'repair-file');

    const visibleRepairs = store.listRepairs(employee);
    assert.equal(visibleRepairs.length, 1);
    assert.equal(visibleRepairs[0].attachments.length, 1);

    const adminRepair = await store.createRepair(admin, {
      pointId: 'krasnogorsk_466',
      priority: 'normal',
      title: 'Admin repair',
      description: 'Admin can create repair without assigned points',
    });
    assert.equal(adminRepair.pointId, 'krasnogorsk_466');
    const updatedRepair = store.updateRepair(admin, repair.id, { status: 'in_progress' });
    assert.equal(updatedRepair.status, 'in_progress');
    assert.equal(store.listRepairs(admin).length, 2);
  } finally {
    for (const key of driveEnvKeys) {
      if (previousDriveEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previousDriveEnv[key];
      }
    }
  }
});

test('admin can create housekeeping expense with receipt and drive fallback', async () => {
  const store = createTempStore();
  store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000045',
      email: 'owner-expenses@example.com',
    }),
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Иван Администратор',
    phone: '+79990000046',
    email: 'admin-expenses@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['expenses'],
    allowedPoints: ['moscow_6231'],
  });
  const employee = store.createUser({
    fullName: 'Петр Сотрудник',
    phone: '+79990000047',
    email: 'employee-expenses@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['expenses'],
    allowedPoints: ['moscow_6231'],
  });

  const driveEnvKeys = [
    'GOOGLE_DRIVE_ACCESS_TOKEN',
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_BASE64',
    'GOOGLE_DRIVE_CLIENT_ID',
    'GOOGLE_DRIVE_CLIENT_SECRET',
    'GOOGLE_DRIVE_REFRESH_TOKEN',
  ];
  const previousDriveEnv = Object.fromEntries(driveEnvKeys.map((key) => [key, process.env[key]]));
  for (const key of driveEnvKeys) {
    delete process.env[key];
  }

  try {
    const receipt = {
      fileName: 'check.pdf',
      dataUrl: `data:application/pdf;base64,${Buffer.from('%PDF-test').toString('base64')}`,
    };

    const expense = await store.createExpense(admin, {
      pointId: 'moscow_6231',
      expenseDate: '2026-07-09',
      expenseType: 'household',
      amount: '123,45',
      paymentMethod: 'cash',
      comment: 'Покупка ламп',
      receipt,
    });
    const otherPointReceipt = {
      fileName: 'other-check.pdf',
      dataUrl: `data:application/pdf;base64,${Buffer.from('%PDF-other-test').toString('base64')}`,
    };
    const otherPointExpense = await store.createExpense(admin, {
      pointId: 'krasnogorsk_466',
      expenseDate: '2026-07-10',
      expenseType: 'repair',
      amount: '321',
      paymentMethod: 'card',
      receipt: otherPointReceipt,
    });

    assert.equal(expense.expenseDate, '2026-07-09');
    assert.equal(expense.expenseType, 'household');
    assert.equal(expense.expenseTypeLabel, 'Хозрасходы');
    assert.equal(expense.amount, '123.45');
    assert.equal(expense.paymentMethodLabel, 'наличные');
    assert.equal(expense.comment, 'Покупка ламп');
    assert.equal(expense.googleDrive.status, 'unavailable');
    assert.equal(expense.googleDrive.sourceUnavailable, true);
    assert.match(expense.receiptUrl, /^\/api\/receipts\//);
    assert.match(expense.receipt.fileName, /^2026-07-09-Иван_Администратор-МОСКВА_6231-[a-f0-9]+\.pdf$/);
    assert.equal(otherPointExpense.pointId, 'krasnogorsk_466');
    assert.equal(otherPointExpense.expenseTypeLabel, 'Ремонт');
    assert.equal(otherPointExpense.amount, '321');

    const file = await store.readReceiptFile(expense.receipt);
    assert.equal(file.mimeType, 'application/pdf');
    assert.equal(file.buffer.toString('utf8'), '%PDF-test');
    const otherPointFile = await store.readReceiptFile(otherPointExpense.receipt);
    assert.equal(otherPointFile.buffer.toString('utf8'), '%PDF-other-test');

    const list = store.listExpenses(admin);
    assert.equal(list.length, 2);
    assert.equal(store.getExpenseByReceiptId(admin, expense.receipt.id).id, expense.id);
    assert.equal(store.getExpenseByReceiptId(admin, otherPointExpense.receipt.id).id, otherPointExpense.id);

    await assert.rejects(
      () => store.createExpense(admin, {
        pointId: 'moscow_6231',
        expenseDate: '2026-07-09',
        expenseType: 'household',
        amount: '100',
        paymentMethod: 'cash',
      }),
      (error) => error instanceof ApiError && error.status === 400 && /чек/i.test(error.message),
    );
    await assert.rejects(
      () => store.createExpense(admin, {
        pointId: 'moscow_6231',
        expenseDate: '2026-07-09',
        amount: '100',
        paymentMethod: 'cash',
        receipt,
      }),
      (error) => error instanceof ApiError && error.status === 400 && /тип расхода/i.test(error.message),
    );

    await assert.rejects(
      () => store.createExpense(employee, {
        pointId: 'moscow_6231',
        expenseDate: '2026-07-09',
        expenseType: 'household',
        amount: '100',
        paymentMethod: 'cash',
        receipt,
      }),
      (error) => error instanceof ApiError && error.status === 403,
    );

    const deletedOtherPoint = await store.deleteExpense(admin, otherPointExpense.id);
    assert.equal(deletedOtherPoint.id, otherPointExpense.id);
    assert.equal(deletedOtherPoint.googleDriveCleanup.status, 'skipped');

    const deleted = await store.deleteExpense(admin, expense.id);
    assert.equal(deleted.id, expense.id);
    assert.equal(deleted.googleDriveCleanup.status, 'skipped');
    assert.equal(store.listExpenses(admin).length, 0);
    assert.equal(store.getExpenseByReceiptId(admin, expense.receipt.id), null);
    assert.equal(store.getExpenseByReceiptId(admin, otherPointExpense.receipt.id), null);
    await assert.rejects(
      () => store.readReceiptFile(expense.receipt),
      (error) => error instanceof ApiError && error.status === 404,
    );
    await assert.rejects(
      () => store.readReceiptFile(otherPointExpense.receipt),
      (error) => error instanceof ApiError && error.status === 404,
    );
  } finally {
    for (const key of driveEnvKeys) {
      if (previousDriveEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previousDriveEnv[key];
      }
    }
  }
});

test('deleting housekeeping expense removes archived Google Drive file', async () => {
  const store = createTempStore();
  store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000048',
      email: 'owner-drive-delete@example.com',
    }),
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Иван Администратор',
    phone: '+79990000049',
    email: 'admin-drive-delete@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['expenses'],
    allowedPoints: ['moscow_6231'],
  });
  const now = new Date().toISOString();
  const receipt = await store.saveReceiptFile({
    id: 'receipt-drive-delete',
    archiveName: 'receipt-drive-delete.pdf',
    buffer: Buffer.from('%PDF-drive-delete'),
    mimeType: 'application/pdf',
    size: 17,
  });
  store.saveJson('expenses.json', [{
    id: 'expense-drive-delete',
    pointId: 'moscow_6231',
    expenseDate: '2026-07-10',
    amount: '500',
    paymentMethod: 'card',
    receipt,
    googleDrive: {
      status: 'uploaded',
      sourceUnavailable: false,
      fileId: 'drive-file-delete-1',
      webViewLink: 'https://drive.google.com/file/d/drive-file-delete-1/view',
      reason: '',
    },
    createdBy: admin.id,
    createdByName: admin.fullName,
    createdAt: now,
    updatedAt: now,
    updatedBy: admin.id,
  }]);

  const previousFetch = global.fetch;
  const previousToken = process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
  const requests = [];
  process.env.GOOGLE_DRIVE_ACCESS_TOKEN = 'test-drive-token';
  global.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    return {
      ok: true,
      status: 204,
      json: async () => ({}),
    };
  };

  try {
    const deleted = await store.deleteExpense(admin, 'expense-drive-delete');
    assert.equal(deleted.id, 'expense-drive-delete');
    assert.equal(deleted.googleDriveCleanup.status, 'deleted');
    assert.equal(deleted.googleDriveCleanup.fileId, 'drive-file-delete-1');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://www.googleapis.com/drive/v3/files/drive-file-delete-1?supportsAllDrives=true');
    assert.equal(requests[0].options.method, 'DELETE');
    assert.equal(requests[0].options.headers.Authorization, 'Bearer test-drive-token');
    assert.equal(store.listExpenses(admin).length, 0);
    await assert.rejects(
      () => store.readReceiptFile(receipt),
      (error) => error instanceof ApiError && error.status === 404,
    );
  } finally {
    global.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
    } else {
      process.env.GOOGLE_DRIVE_ACCESS_TOKEN = previousToken;
    }
  }
});

test('housekeeping receipt upload is shared by link in Google Drive', async () => {
  const store = createTempStore();
  const admin = store.createUser({
    fullName: 'Admin Public Receipt',
    phone: '+79990000183',
    email: 'admin-public-receipt@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['expenses'],
    allowedPoints: ['moscow_6231'],
  });

  const previousFetch = global.fetch;
  const previousToken = process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
  const previousFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
  const requests = [];
  let folderCounter = 0;
  process.env.GOOGLE_DRIVE_ACCESS_TOKEN = 'test-drive-token';
  process.env.GOOGLE_DRIVE_FOLDER_ID = 'root-folder-1';

  global.fetch = async (url, options = {}) => {
    const request = { url: String(url), options };
    requests.push(request);
    if (request.url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'expense-receipt-file-1',
          webViewLink: 'https://drive.google.com/file/d/expense-receipt-file-1/view',
        }),
      };
    }
    if (request.url.startsWith('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true') && options.method === 'POST') {
      folderCounter += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: `expense-folder-${folderCounter}`, name: JSON.parse(options.body).name }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ files: [] }),
    };
  };

  try {
    const expense = await store.createExpense(admin, {
      pointId: 'moscow_6231',
      expenseDate: '2026-07-11',
      expenseType: 'other',
      amount: '900',
      paymentMethod: 'card',
      receipt: {
        fileName: 'receipt.pdf',
        dataUrl: `data:application/pdf;base64,${Buffer.from('%PDF-public-receipt').toString('base64')}`,
      },
    });

    assert.equal(expense.googleDrive.status, 'uploaded');
    assert.equal(expense.googleDrive.fileId, 'expense-receipt-file-1');
    assert.equal(expense.googleDrive.publicAccess, 'anyone_with_link');
    const publicPermissionRequests = googleDrivePublicPermissionRequests(requests, 'expense-receipt-file-1');
    assert.equal(publicPermissionRequests.length, 1);
    assertGoogleDrivePublicPermission(publicPermissionRequests[0]);
  } finally {
    global.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
    } else {
      process.env.GOOGLE_DRIVE_ACCESS_TOKEN = previousToken;
    }
    if (previousFolderId === undefined) {
      delete process.env.GOOGLE_DRIVE_FOLDER_ID;
    } else {
      process.env.GOOGLE_DRIVE_FOLDER_ID = previousFolderId;
    }
  }
});

test('employee documents are archived and deleted in Google Drive', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000050',
      email: 'owner-employee-docs@example.com',
    }),
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Петр Документов',
    phone: '+79990000051',
    email: 'employee-docs@example.com',
    password: 'EmployeePass123',
    role: 'employee',
    allowedSections: ['employees'],
    allowedPoints: ['moscow_6231'],
  });

  const previousFetch = global.fetch;
  const previousToken = process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
  const previousFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
  const requests = [];
  let folderCounter = 0;
  process.env.GOOGLE_DRIVE_ACCESS_TOKEN = 'test-drive-token';
  process.env.GOOGLE_DRIVE_FOLDER_ID = 'root-folder-1';
  global.fetch = async (url, options = {}) => {
    const request = { url: String(url), options };
    requests.push(request);
    if (request.url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'employee-document-file-1',
          webViewLink: 'https://drive.google.com/file/d/employee-document-file-1/view',
        }),
      };
    }
    if (request.url.includes('/drive/v3/files/employee-document-file-1') && options.method === 'DELETE') {
      return {
        ok: true,
        status: 204,
        json: async () => ({}),
      };
    }
    if (request.url.startsWith('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true') && options.method === 'POST') {
      folderCounter += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: `folder-${folderCounter}`, name: JSON.parse(options.body).name }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ files: [] }),
    };
  };

  try {
    const dataUrl = `data:application/pdf;base64,${Buffer.from('%PDF-employee-doc').toString('base64')}`;
    const added = await store.addEmployeeDocument(owner, employee.id, {
      documentType: 'passport_first',
      file: {
        fileName: 'passport.pdf',
        dataUrl,
      },
    });
    assert.equal(added.document.type, 'passport_first');
    assert.equal(added.document.typeLabel, 'Паспорт 1-ая');
    assert.equal(added.document.googleDrive.fileId, 'employee-document-file-1');
    assert.equal(added.document.googleDrive.publicAccess, 'anyone_with_link');
    assert.match(added.document.fileName, /^\d{4}-\d{2}-\d{2}-Паспорт_1-ая-[a-f0-9]+\.pdf$/);
    assert.equal(added.user.employeeDocuments.length, 1);
    const publicPermissionRequests = googleDrivePublicPermissionRequests(requests, 'employee-document-file-1');
    assert.equal(publicPermissionRequests.length, 1);
    assertGoogleDrivePublicPermission(publicPermissionRequests[0]);

    const createdFolderNames = requests
      .filter((request) => request.options.method === 'POST' && request.url.startsWith('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true'))
      .map((request) => JSON.parse(request.options.body).name);
    assert.deepEqual(createdFolderNames, ['Документы сотрудников', 'Петр Документов']);

    const deleted = await store.deleteEmployeeDocument(owner, employee.id, added.document.id);
    assert.equal(deleted.googleDriveCleanup.status, 'deleted');
    assert.equal(deleted.user.employeeDocuments.length, 0);
    assert.ok(requests.some((request) => (
      request.url === 'https://www.googleapis.com/drive/v3/files/employee-document-file-1?supportsAllDrives=true'
      && request.options.method === 'DELETE'
    )));
  } finally {
    global.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
    } else {
      process.env.GOOGLE_DRIVE_ACCESS_TOKEN = previousToken;
    }
    if (previousFolderId === undefined) {
      delete process.env.GOOGLE_DRIVE_FOLDER_ID;
    } else {
      process.env.GOOGLE_DRIVE_FOLDER_ID = previousFolderId;
    }
  }
});

test('employee document upload falls back to service account when OAuth refresh fails', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner OAuth Fallback',
    phone: '+79990000161',
    email: 'owner-oauth-fallback@example.com',
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Employee OAuth Fallback',
    phone: '+79990000162',
    email: 'employee-oauth-fallback@example.com',
    password: 'EmployeePass123',
    role: 'employee',
  });
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const serviceAccount = {
    client_email: 'crmzona-test@example.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };

  const previousFetch = global.fetch;
  const envKeys = [
    'GOOGLE_DRIVE_ACCESS_TOKEN',
    'GOOGLE_DRIVE_CLIENT_ID',
    'GOOGLE_DRIVE_CLIENT_SECRET',
    'GOOGLE_DRIVE_REFRESH_TOKEN',
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_DRIVE_SERVICE_ACCOUNT_BASE64',
    'GOOGLE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_SERVICE_ACCOUNT_BASE64',
    'GOOGLE_DRIVE_FOLDER_ID',
  ];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const tokenGrantTypes = [];
  const requests = [];
  process.env.GOOGLE_DRIVE_CLIENT_ID = 'broken-client-id';
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = 'broken-client-secret';
  process.env.GOOGLE_DRIVE_REFRESH_TOKEN = 'broken-refresh-token';
  process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON = JSON.stringify(serviceAccount);
  process.env.GOOGLE_DRIVE_FOLDER_ID = 'employee-docs-root';
  delete process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
  delete process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_BASE64;
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  delete process.env.GOOGLE_SERVICE_ACCOUNT_BASE64;

  global.fetch = async (url, options = {}) => {
    const requestUrl = String(url);
    requests.push({ url: requestUrl, options });
    if (requestUrl === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(String(options.body));
      const grantType = body.get('grant_type');
      tokenGrantTypes.push(grantType);
      if (grantType === 'refresh_token') {
        return {
          ok: false,
          status: 400,
          json: async () => ({ error: 'invalid_grant' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'service-account-token' }),
      };
    }
    if (requestUrl.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      assert.equal(options.headers.Authorization, 'Bearer service-account-token');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'employee-document-service-account-file',
          webViewLink: 'https://drive.google.com/file/d/employee-document-service-account-file/view',
        }),
      };
    }
    if (requestUrl.startsWith('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true')) {
      if (options.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: `folder-${JSON.parse(options.body).name}` }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ files: [] }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ files: [] }),
    };
  };

  try {
    const dataUrl = `data:application/pdf;base64,${Buffer.from('%PDF-fallback-doc').toString('base64')}`;
    const added = await store.addEmployeeDocument(owner, employee.id, {
      documentType: 'inn',
      file: {
        fileName: 'inn.pdf',
        dataUrl,
      },
    });

    assert.deepEqual(tokenGrantTypes, [
      'refresh_token',
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    ]);
    assert.equal(added.document.googleDrive.status, 'uploaded');
    assert.equal(added.document.googleDrive.fileId, 'employee-document-service-account-file');
    assert.equal(added.document.googleDrive.publicAccess, 'anyone_with_link');
    assert.equal(added.user.employeeDocuments.length, 1);
    const publicPermissionRequests = requests.filter((request) => (
      request.url === 'https://www.googleapis.com/drive/v3/files/employee-document-service-account-file/permissions?supportsAllDrives=true&fields=id'
      && request.options.method === 'POST'
    ));
    assert.equal(publicPermissionRequests.length, 1);
    assertGoogleDrivePublicPermission(publicPermissionRequests[0]);
  } finally {
    global.fetch = previousFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

test('employee document upload stores a site copy when Google Drive rejects the file', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Owner Local Document',
    phone: '+79990000171',
    email: 'owner-local-document@example.com',
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Employee Local Document',
    phone: '+79990000172',
    email: 'employee-local-document@example.com',
    password: 'EmployeePass123',
    role: 'employee',
  });
  const previousFetch = global.fetch;
  const previousToken = process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
  process.env.GOOGLE_DRIVE_ACCESS_TOKEN = 'test-drive-token';
  global.fetch = async () => ({
    ok: false,
    status: 403,
    json: async () => ({
      error: { message: 'Service Accounts do not have storage quota.' },
    }),
  });

  try {
    const fileBytes = Buffer.from('%PDF-site-copy-doc');
    const added = await store.addEmployeeDocument(owner, employee.id, {
      documentType: 'snils',
      file: {
        fileName: 'snils.pdf',
        dataUrl: `data:application/pdf;base64,${fileBytes.toString('base64')}`,
      },
    });
    const savedUser = store.getUserById(employee.id);
    const savedDocument = savedUser.employeeDocuments[0];
    const file = await store.getEmployeeDocumentFile(owner, employee.id, savedDocument.id);

    assert.equal(added.document.googleDrive.status, 'failed');
    assert.equal(added.document.localUrl.includes(`/api/users/${employee.id}/documents/`), true);
    assert.equal(savedUser.employeeDocuments.length, 1);
    assert.equal(file.mimeType, 'application/pdf');
    assert.equal(file.buffer.toString('utf8'), fileBytes.toString('utf8'));
  } finally {
    global.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
    } else {
      process.env.GOOGLE_DRIVE_ACCESS_TOKEN = previousToken;
    }
  }
});

test('retail point legal entity options use company short names', () => {
  const options = retailPointCompanyOptions([
    { id: 'company-a', shortName: 'OIA', name: 'Company OIA', pointIds: ['moscow_6231'] },
    { id: 'company-b', shortName: 'BNF', name: 'Company BNF', pointIds: ['krasnogorsk_466'] },
    { id: 'company-c', shortName: 'OIA', name: 'Duplicate OIA', pointIds: ['moscow_6231'] },
  ], {
    role: 'admin',
    allowedSections: ['points'],
    allowedPoints: ['moscow_6231'],
  });

  assert.deepEqual(options.map((option) => option.value), ['OIA']);
  assert.equal(options[0].label, 'OIA');
});

test('retail point seed fills an empty store', () => {
  const store = createTempStore();
  const owner = store.createUser({
    fullName: 'Seed Owner',
    phone: '+79990000069',
    email: 'owner-retail-seed@example.com',
    password: 'OwnerPass123',
  });

  const points = store.listRetailPoints(owner);
  const saved = store.loadJson('retail_points.json', []);

  assert.equal(points.length, 26);
  assert.equal(saved.length, 26);
  assert.ok(points.some((point) => point.name.endsWith('_123')));
  assert.ok(points.some((point) => point.rentCost === '125000'));
  assert.equal(points.find((point) => point.name === 'МОСКВА_6231').profitDistributionRate, '100');
  [
    'НАХАБИНО_41',
    'КРАСНОГОРСК_455',
    'ИСТРА_123',
    'WB Сказка',
    'КРАСНОГОРСК_452',
    'НИКОЛО_УРЮПИНО_4',
    'КРАСНОГОРСК_466',
  ].forEach((pointName) => {
    assert.equal(points.find((point) => point.name === pointName).profitDistributionRate, '50');
  });
});

test('retail points can store cards and Google Drive documents', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000070',
      email: 'owner-retail-points@example.com',
    }),
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Ольга Администратор',
    phone: '+79990000072',
    email: 'retail-admin@example.com',
    password: 'AdminPass123',
    role: 'admin',
    unofficialSalary: '25000',
    allowedSections: ['points'],
    allowedPoints: ['moscow_6231', 'krasnogorsk_466'],
  });

  const defaults = store.listRetailPoints(owner);
  assert.ok(defaults.some((point) => point.name === 'МОСКВА_6231'));

  const point = store.createRetailPoint(owner, {
    name: 'САНКТ-ПЕТЕРБУРГ_100',
    address: 'Невский проспект, 10',
    landlord: 'ООО Аренда',
    legalEntity: 'ООО CRMZona',
    rentCost: '125000',
    ownerName: 'Иван Собственник',
    phone: '+79990000071',
    email: 'spb-point@example.com',
    comment: 'Rent test',
    internet: {
      provider: 'Ростелеком',
      payment: 'invoice',
      contractNumber: 'LS-100',
      contractHolder: 'ООО CRMZona',
      tariff: '300 Мбит',
      login: 'spb-login',
      password: 'spb-pass',
    },
    video: {
      operator: 'ВидеоОператор',
      camerasCount: '6',
      contractNumber: 'CAM-100',
      contractHolder: 'ООО CRMZona',
      tariff: 'Архив 30 дней',
      login: 'cam-login',
      password: 'cam-pass',
    },
  });

  assert.equal(point.name, 'САНКТ-ПЕТЕРБУРГ_100');
  assert.equal(point.curatorAdminId, '');
  assert.equal(point.curatorAdminName, '');
  assert.equal(point.rentCost, '125000');
  assert.equal(point.profitDistributionRate, '100');
  assert.equal(point.comment, 'Rent test');
  assert.equal(point.internet.payment, 'invoice');
  assert.equal(point.video.camerasCount, '6');

  const assignedAdmin = store.updateUser(owner, admin.id, {
    fullName: admin.fullName,
    phone: admin.phone,
    email: admin.email,
    role: 'admin',
    unofficialSalary: admin.unofficialSalary,
    allowedSections: admin.allowedSections,
    allowedPoints: [...admin.allowedPoints, point.id],
  });
  const assignedPoint = store.listRetailPoints(owner).find((item) => item.id === point.id);
  assert.equal(assignedPoint.curatorAdminId, assignedAdmin.id);
  assert.equal(assignedPoint.curatorAdminName, assignedAdmin.fullName);

  const updated = store.updateRetailPoint(owner, point.id, {
    ...point,
    profitDistributionRate: '75',
    internet: {
      ...point.internet,
      login: 'updated-login',
    },
  });
  assert.equal(updated.internet.login, 'updated-login');
  assert.equal(updated.profitDistributionRate, '75');
  assert.equal(updated.curatorAdminName, 'Ольга Администратор');

  const previousFetch = global.fetch;
  const previousToken = process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
  const previousFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
  const previousRetailFolderId = process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_ID;
  const previousRetailFolderName = process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_NAME;
  const requests = [];
  let folderCounter = 0;
  process.env.GOOGLE_DRIVE_ACCESS_TOKEN = 'test-drive-token';
  process.env.GOOGLE_DRIVE_FOLDER_ID = 'root-folder-1';
  delete process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_ID;
  delete process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_NAME;
  global.fetch = async (url, options = {}) => {
    const request = { url: String(url), options };
    requests.push(request);
    if (request.url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'retail-point-document-file-1',
          webViewLink: 'https://drive.google.com/file/d/retail-point-document-file-1/view',
        }),
      };
    }
    if (request.url.includes('/drive/v3/files/retail-point-document-file-1') && options.method === 'DELETE') {
      return {
        ok: true,
        status: 204,
        json: async () => ({}),
      };
    }
    if (request.url.startsWith('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true') && options.method === 'POST') {
      folderCounter += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: `retail-folder-${folderCounter}`, name: JSON.parse(options.body).name }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ files: [] }),
    };
  };

  try {
    const dataUrl = `data:application/pdf;base64,${Buffer.from('%PDF-retail-point-doc').toString('base64')}`;
    const added = await store.addRetailPointDocument(owner, point.id, {
      file: {
        fileName: 'lease.pdf',
        dataUrl,
      },
    });
    assert.equal(added.document.googleDrive.fileId, 'retail-point-document-file-1');
    assert.equal(added.document.googleDrive.publicAccess, 'anyone_with_link');
    assert.match(added.document.fileName, /^\d{4}-\d{2}-\d{2}-lease-[a-f0-9]+\.pdf$/);
    assert.equal(added.point.documents.length, 1);
    const publicPermissionRequests = googleDrivePublicPermissionRequests(requests, 'retail-point-document-file-1');
    assert.equal(publicPermissionRequests.length, 1);
    assertGoogleDrivePublicPermission(publicPermissionRequests[0]);

    const createdFolderNames = requests
      .filter((request) => request.options.method === 'POST' && request.url.startsWith('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true'))
      .map((request) => JSON.parse(request.options.body).name);
    assert.deepEqual(createdFolderNames, ['Документы по Торговым точкам', 'САНКТ-ПЕТЕРБУРГ_100']);

    const deleted = await store.deleteRetailPointDocument(owner, point.id, added.document.id);
    assert.equal(deleted.googleDriveCleanup.status, 'deleted');
    assert.equal(deleted.point.documents.length, 0);
    assert.ok(requests.some((request) => (
      request.url === 'https://www.googleapis.com/drive/v3/files/retail-point-document-file-1?supportsAllDrives=true'
      && request.options.method === 'DELETE'
    )));
  } finally {
    global.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
    } else {
      process.env.GOOGLE_DRIVE_ACCESS_TOKEN = previousToken;
    }
    if (previousFolderId === undefined) {
      delete process.env.GOOGLE_DRIVE_FOLDER_ID;
    } else {
      process.env.GOOGLE_DRIVE_FOLDER_ID = previousFolderId;
    }
    if (previousRetailFolderId === undefined) {
      delete process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_ID;
    } else {
      process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_ID = previousRetailFolderId;
    }
    if (previousRetailFolderName === undefined) {
      delete process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_NAME;
    } else {
      process.env.GOOGLE_DRIVE_RETAIL_POINT_DOCUMENTS_FOLDER_NAME = previousRetailFolderName;
    }
  }
});

test('companies can store requisites, point links and Google Drive documents', async () => {
  const store = createTempStore();
  const owner = store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000080',
      email: 'owner-companies@example.com',
    }),
    password: 'OwnerPass123',
  });
  const admin = store.createUser({
    fullName: 'Ольга Компании',
    phone: '+79990000081',
    email: 'company-admin@example.com',
    password: 'AdminPass123',
    role: 'admin',
    allowedSections: ['companies'],
    allowedPoints: ['moscow_6231'],
  });

  const company = store.createCompany(owner, {
    shortName: 'ИП ТСТ',
    name: 'Индивидуальный предприниматель Тест Сергей Петрович',
    legalAddress: 'г Москва, тестовая улица, д 1',
    inn: '770000000001',
    ogrnip: '325770000000001',
    phone: '+79990000082',
    email: 'company-test@example.com',
    bankName: 'ПАО Тест Банк',
    bankBik: '044525000',
    bankAccount: '40802810000000000001',
    bankCorrespondentAccount: '30101810000000000001',
    pointIds: ['moscow_6231'],
  });

  assert.equal(company.shortName, 'ИП ТСТ');
  assert.equal(company.taxRate, '8');
  assert.deepEqual(company.pointNames, ['МОСКВА_6231']);
  assert.throws(
    () => store.createCompany(owner, {
      shortName: 'ИП ДБЛ',
      name: 'Индивидуальный предприниматель Дубль Точка',
      pointIds: ['moscow_6231'],
    }),
    (error) => error instanceof ApiError && error.status === 409 && /уже привязана/.test(error.message),
  );
  const otherCompany = store.createCompany(owner, {
    shortName: 'ИП КРГ',
    name: 'Индивидуальный предприниматель Красногорск',
    pointIds: ['krasnogorsk_466'],
  });
  assert.throws(
    () => store.updateCompany(owner, otherCompany.id, { ...otherCompany, pointIds: ['moscow_6231'] }),
    (error) => error instanceof ApiError && error.status === 409 && /уже привязана/.test(error.message),
  );
  assert.throws(
    () => store.updateCompany(admin, company.id, { ...company, pointIds: ['krasnogorsk_466'] }),
    (error) => error instanceof ApiError && error.status === 403,
  );

  const updated = store.updateCompany(admin, company.id, {
    ...company,
    bankName: 'ПАО Новый Банк',
    taxRate: '6',
    pointIds: ['moscow_6231'],
  });
  assert.equal(updated.bankName, 'ПАО Новый Банк');
  assert.equal(updated.taxRate, '6');

  const previousFetch = global.fetch;
  const previousToken = process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
  const previousFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
  const previousCompanyFolderId = process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_ID;
  const previousCompanyFolderName = process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_NAME;
  const requests = [];
  let folderCounter = 0;
  process.env.GOOGLE_DRIVE_ACCESS_TOKEN = 'test-drive-token';
  process.env.GOOGLE_DRIVE_FOLDER_ID = 'root-folder-1';
  delete process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_ID;
  delete process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_NAME;
  global.fetch = async (url, options = {}) => {
    const request = { url: String(url), options };
    requests.push(request);
    if (request.url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'company-document-file-1',
          webViewLink: 'https://drive.google.com/file/d/company-document-file-1/view',
        }),
      };
    }
    if (request.url.includes('/drive/v3/files/company-document-file-1') && options.method === 'DELETE') {
      return {
        ok: true,
        status: 204,
        json: async () => ({}),
      };
    }
    if (request.url.startsWith('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true') && options.method === 'POST') {
      folderCounter += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: `company-folder-${folderCounter}`, name: JSON.parse(options.body).name }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ files: [] }),
    };
  };

  try {
    const dataUrl = `data:application/pdf;base64,${Buffer.from('%PDF-company-doc').toString('base64')}`;
    const added = await store.addCompanyDocument(owner, company.id, {
      file: {
        fileName: 'requisites.pdf',
        dataUrl,
      },
    });
    assert.equal(added.document.googleDrive.fileId, 'company-document-file-1');
    assert.equal(added.document.googleDrive.publicAccess, 'anyone_with_link');
    assert.match(added.document.fileName, /^\d{4}-\d{2}-\d{2}-requisites-[a-f0-9]+\.pdf$/);
    assert.equal(added.company.documents.length, 1);
    const publicPermissionRequests = googleDrivePublicPermissionRequests(requests, 'company-document-file-1');
    assert.equal(publicPermissionRequests.length, 1);
    assertGoogleDrivePublicPermission(publicPermissionRequests[0]);

    const createdFolderNames = requests
      .filter((request) => request.options.method === 'POST' && request.url.startsWith('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true'))
      .map((request) => JSON.parse(request.options.body).name);
    assert.deepEqual(createdFolderNames, ['Документы по компаниям', 'ИП ТСТ']);

    const deleted = await store.deleteCompanyDocument(owner, company.id, added.document.id);
    assert.equal(deleted.googleDriveCleanup.status, 'deleted');
    assert.equal(deleted.company.documents.length, 0);
    assert.ok(requests.some((request) => (
      request.url === 'https://www.googleapis.com/drive/v3/files/company-document-file-1?supportsAllDrives=true'
      && request.options.method === 'DELETE'
    )));
  } finally {
    global.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.GOOGLE_DRIVE_ACCESS_TOKEN;
    } else {
      process.env.GOOGLE_DRIVE_ACCESS_TOKEN = previousToken;
    }
    if (previousFolderId === undefined) {
      delete process.env.GOOGLE_DRIVE_FOLDER_ID;
    } else {
      process.env.GOOGLE_DRIVE_FOLDER_ID = previousFolderId;
    }
    if (previousCompanyFolderId === undefined) {
      delete process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_ID;
    } else {
      process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_ID = previousCompanyFolderId;
    }
    if (previousCompanyFolderName === undefined) {
      delete process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_NAME;
    } else {
      process.env.GOOGLE_DRIVE_COMPANY_DOCUMENTS_FOLDER_NAME = previousCompanyFolderName;
    }
  }
});

test('owner can maintain employee directory records', () => {
  const store = createTempStore();
  const owner = store.createUser({
    ...validateRegistration({
      fullName: 'Анна Владелец',
      phone: '+79990000021',
      email: 'owner-directory@example.com',
    }),
    password: 'OwnerPass123',
  });
  const employee = store.createUser({
    fullName: 'Петр Админ',
    phone: '+79990000022',
    email: 'admin-directory@example.com',
    password: 'AdminPass123',
    role: 'admin',
    position: 'Управляющий',
    officialSalary: '100000',
    unofficialSalary: '25000',
    hireDate: '2026-01-15',
    officialEmployment: true,
  });

  assert.equal(employee.role, 'admin');
  assert.equal(employee.lastName, 'Петр');
  assert.equal(employee.firstName, 'Админ');
  assert.equal(employee.position, 'Управляющий');
  assert.equal(employee.officialSalary, '100000');
  assert.equal(employee.unofficialSalary, '25000');
  assert.equal(employee.hireDate, '2026-01-15');
  assert.equal(employee.officialEmployment, true);

  assert.throws(
    () => store.updateUser(owner, employee.id, {
      ...employee,
      unofficialSalary: '',
      role: 'admin',
    }),
    (error) => error instanceof ApiError && error.status === 400,
  );

  const updated = store.updateUser(owner, employee.id, {
    lastName: 'Петров',
    firstName: 'Петр',
    middleName: 'Петрович',
    phone: '+79990000023',
    email: 'admin-updated@example.com',
    position: 'Администратор',
    officialSalary: '110000,50',
    unofficialSalary: '30000',
    hireDate: '2026-02-01',
    officialEmployment: false,
    role: 'employee',
    allowedPoints: ['moscow_6231'],
  });

  assert.equal(updated.role, 'employee');
  assert.equal(updated.fullName, 'Петров Петр Петрович');
  assert.equal(updated.lastName, 'Петров');
  assert.equal(updated.firstName, 'Петр');
  assert.equal(updated.middleName, 'Петрович');
  assert.equal(updated.position, 'Администратор');
  assert.equal(updated.officialSalary, '110000.5');
  assert.equal(updated.unofficialSalary, '');
  assert.equal(updated.officialEmployment, false);

  store.saveSchedule(owner, 'moscow_6231', '2026-06', [{
    employeeId: employee.id,
    days: { 1: { rateRub: '10', issuedCount: '1' } },
  }]);
  store.deleteUser(owner, employee.id);
  const schedule = store.getSchedule('moscow_6231', '2026-06', owner);
  assert.equal(schedule.rows.some((row) => row.employeeId === employee.id), false);
});

test('store uses persistent disk fallback when primary data directory is not writable', () => {
  const primaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-schedule-primary-'));
  const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-schedule-fallback-'));
  const previousFallback = process.env.FALLBACK_DATA_DIR;
  process.env.FALLBACK_DATA_DIR = fallbackDir;

  const store = new Store(primaryDir);
  const fsModule = require('node:fs');
  const originalWriteFileSync = fsModule.writeFileSync;

  fsModule.writeFileSync = function patchedWriteFileSync(filePath, ...args) {
    if (String(filePath).startsWith(primaryDir)) {
      const error = new Error(`EPERM simulated for ${filePath}`);
      error.code = 'EPERM';
      throw error;
    }
    return originalWriteFileSync.call(this, filePath, ...args);
  };

  try {
    store.saveJson('users.json', [{ id: 'u1', fullName: 'Тест' }]);
    assert.equal(store.storageStatus().persistent, true);
    assert.equal(store.storageStatus().fallback, 'disk');
    assert.equal(store.dataDir, fallbackDir);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(fallbackDir, 'users.json'), 'utf8')),
      [{ id: 'u1', fullName: 'Тест' }],
    );
  } finally {
    fsModule.writeFileSync = originalWriteFileSync;
    if (previousFallback === undefined) {
      delete process.env.FALLBACK_DATA_DIR;
    } else {
      process.env.FALLBACK_DATA_DIR = previousFallback;
    }
  }
});

test('supabase store falls back when remote fetch fails', async () => {
  const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-schedule-supabase-fallback-'));
  const previousUrl = process.env.SUPABASE_URL;
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const previousFallbackDir = process.env.SUPABASE_FALLBACK_DATA_DIR;
  const previousFetch = global.fetch;

  process.env.SUPABASE_URL = 'https://unavailable.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
  process.env.SUPABASE_FALLBACK_DATA_DIR = fallbackDir;
  global.fetch = async () => {
    throw new TypeError('fetch failed');
  };

  try {
    const store = new SupabaseStore();
    await store.saveJson('users.json', [{ id: 'u1', fullName: 'Fallback User' }]);
    const users = await store.loadJson('users.json', []);
    const status = store.storageStatus();

    assert.deepEqual(users, [{ id: 'u1', fullName: 'Fallback User' }]);
    assert.equal(status.persistent, false);
    assert.equal(status.fallback, 'supabase-unavailable');
    assert.match(status.message, /Supabase/);
  } finally {
    global.fetch = previousFetch;
    if (previousUrl === undefined) {
      delete process.env.SUPABASE_URL;
    } else {
      process.env.SUPABASE_URL = previousUrl;
    }
    if (previousKey === undefined) {
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    } else {
      process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
    }
    if (previousFallbackDir === undefined) {
      delete process.env.SUPABASE_FALLBACK_DATA_DIR;
    } else {
      process.env.SUPABASE_FALLBACK_DATA_DIR = previousFallbackDir;
    }
  }
});

test('supabase store recovers after fallback when remote returns', async () => {
  const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-schedule-supabase-recovery-'));
  const previousUrl = process.env.SUPABASE_URL;
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const previousFallbackDir = process.env.SUPABASE_FALLBACK_DATA_DIR;
  const previousFetch = global.fetch;
  let online = false;
  const remote = new Map();

  process.env.SUPABASE_URL = 'https://recovered.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
  process.env.SUPABASE_FALLBACK_DATA_DIR = fallbackDir;
  global.fetch = async (url, options = {}) => {
    if (!online) throw new TypeError('fetch failed');
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      remote.set(body.key, body.value);
      return { ok: true, text: async () => '' };
    }
    const key = String(url).match(/key=eq\.([^&]+)/)?.[1];
    const value = key ? remote.get(decodeURIComponent(key)) : undefined;
    return {
      ok: true,
      json: async () => (value === undefined ? [] : [{ value }]),
      text: async () => '',
    };
  };

  try {
    const store = new SupabaseStore();
    await store.saveJson('users.json', [{ id: 'fallback' }]);
    assert.equal(store.storageStatus().fallback, 'supabase-unavailable');

    store.lastRecoveryAttemptAt = 0;
    online = true;
    await store.saveJson('users.json', [{ id: 'remote' }]);
    const users = await store.loadJson('users.json', []);

    assert.deepEqual(users, [{ id: 'remote' }]);
    assert.equal(store.storageStatus().persistent, true);
    assert.equal(store.storageStatus().fallback, 'supabase');
  } finally {
    global.fetch = previousFetch;
    if (previousUrl === undefined) {
      delete process.env.SUPABASE_URL;
    } else {
      process.env.SUPABASE_URL = previousUrl;
    }
    if (previousKey === undefined) {
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    } else {
      process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
    }
    if (previousFallbackDir === undefined) {
      delete process.env.SUPABASE_FALLBACK_DATA_DIR;
    } else {
      process.env.SUPABASE_FALLBACK_DATA_DIR = previousFallbackDir;
    }
  }
});

test('store selects existing disk fallback during startup when primary data directory is not writable', () => {
  const primaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-schedule-primary-'));
  const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-schedule-fallback-'));
  fs.writeFileSync(
    path.join(fallbackDir, 'users.json'),
    JSON.stringify([{ id: 'u1', fullName: 'Сохраненный пользователь' }]),
    'utf8',
  );
  fs.writeFileSync(path.join(fallbackDir, 'sessions.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(fallbackDir, 'schedules.json'), '{}', 'utf8');

  const previousFallback = process.env.FALLBACK_DATA_DIR;
  process.env.FALLBACK_DATA_DIR = fallbackDir;
  const fsModule = require('node:fs');
  const originalWriteFileSync = fsModule.writeFileSync;

  fsModule.writeFileSync = function patchedWriteFileSync(filePath, ...args) {
    if (String(filePath).startsWith(primaryDir)) {
      const error = new Error(`EPERM simulated for ${filePath}`);
      error.code = 'EPERM';
      throw error;
    }
    return originalWriteFileSync.call(this, filePath, ...args);
  };

  try {
    const store = new Store(primaryDir);
    assert.equal(store.dataDir, fallbackDir);
    assert.equal(store.storageStatus().persistent, true);
    assert.equal(store.storageStatus().fallback, 'disk');
    assert.equal(store.listUsers()[0].fullName, 'Сохраненный пользователь');
  } finally {
    fsModule.writeFileSync = originalWriteFileSync;
    if (previousFallback === undefined) {
      delete process.env.FALLBACK_DATA_DIR;
    } else {
      process.env.FALLBACK_DATA_DIR = previousFallback;
    }
  }
});
