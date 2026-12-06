import { expect, type APIRequestContext, type PlaywrightWorkerArgs } from '@playwright/test';

const defaultBaseURL = 'http://localhost:3003';

type StorageState = Awaited<ReturnType<APIRequestContext['storageState']>>;

/**
 * The seeded administrator, for provider setup the journey under test does not
 * cover. Contexts share Playwright's keep-alive pool. Close each admin request's
 * connection so no idle admin socket survives the browser journey and races
 * the server's keep-alive timeout when cleanup reuses it.
 */
export async function signInAdmin(playwright: PlaywrightWorkerArgs['playwright'], baseURL = defaultBaseURL) {
  const request = async <T>(storageState: StorageState | undefined, send: (request: APIRequestContext) => Promise<T>) => {
    const context = await playwright.request.newContext({
      baseURL, storageState, extraHTTPHeaders: { Connection: 'close' },
    });
    try {
      return await send(context);
    } finally {
      await context.dispose();
    }
  };
  const storageState = await request(undefined, async (context) => {
    const signIn = await context.post('/api/auth/sign-in/email', {
      headers: { Origin: baseURL },
      data: { email: 'admin-e2e@example.test', password: 'TestAccount#2026' },
    });
    expect(signIn.ok()).toBe(true);
    return context.storageState();
  });

  return {
    cookies: storageState.cookies,
    createProvider: (data: Record<string, unknown>) => request(storageState, async (context) => {
      const created = await context.post('/api/admin/providers', { data });
      expect(created.status()).toBe(201);
      return (await created.json()).provider as { id: string; slug: string };
    }),
    deleteProvider: (id: string) => request(storageState, async (context) => {
      const deleted = await context.delete(`/api/admin/providers/${id}`);
      expect(deleted.ok()).toBe(true);
    }),
  };
}

/**
 * A new account of its own, active whatever the access policy is. Per-user
 * settings, such as the reader sharing default, then cannot leak between
 * parallel journeys that would otherwise share the seeded administrator.
 */
export async function createAccount(playwright: PlaywrightWorkerArgs['playwright'], label: string, baseURL = defaultBaseURL) {
  const email = `${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const password = 'TestAccount#2026';
  const anonymous = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Connection: 'close' } });
  try {
    // Pending under the Approve policy, which another journey may have chosen; approved below.
    await anonymous.post('/api/auth/sign-up/email', { headers: { Origin: baseURL }, data: { name: label, email, password } });
  } finally {
    await anonymous.dispose();
  }
  const admin = await signInAdmin(playwright, baseURL);
  const context = await playwright.request.newContext({ baseURL, storageState: { cookies: admin.cookies, origins: [] },
    extraHTTPHeaders: { Connection: 'close' } });
  try {
    const listed = await context.get(`/api/admin/users?search=${encodeURIComponent(email)}`);
    expect(listed.ok()).toBe(true);
    const [user] = (await listed.json()).users as { id: string; accessStatus: string }[];
    expect(user).toBeDefined();
    if (user.accessStatus !== 'active') {
      expect((await context.patch(`/api/admin/users/${user.id}`, { data: { accessStatus: 'active' } })).ok()).toBe(true);
    }
    return {
      email,
      password,
      remove: async () => {
        const removal = await playwright.request.newContext({ baseURL, storageState: { cookies: admin.cookies, origins: [] },
          extraHTTPHeaders: { Connection: 'close' } });
        try {
          const deleted = await removal.post('/api/admin/users/delete', { data: { userIds: [user.id] } });
          expect(deleted.ok(), `${deleted.status()} ${await deleted.text()}`).toBe(true);
        } finally {
          await removal.dispose();
        }
      },
    };
  } finally {
    await context.dispose();
  }
}
