import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const AUTH_HINT_KEY = 'family-friends-auth-session-v1';

const STUB_MODULES = {
  'virtual:firebase-app': `
    export function initializeApp(config) {
      return globalThis.__authTestEnv.firebaseApp.initializeApp(config);
    }
  `,
  'virtual:firebase-firestore': `
    export function initializeFirestore(app, options) {
      return globalThis.__authTestEnv.firestore.initializeFirestore(app, options);
    }
    export function persistentLocalCache(options) {
      return { type: 'persistentLocalCache', options };
    }
    export function persistentMultipleTabManager() {
      return { type: 'persistentMultipleTabManager' };
    }
  `,
  'virtual:firebase-app-check': `
    export function initializeAppCheck(app, options) {
      return { app, options };
    }
    export class ReCaptchaV3Provider {
      constructor(key) { this.key = key; }
    }
  `,
  'virtual:firebase-auth-client': `
    export function createFirebaseAuthClient(app) {
      return globalThis.__authTestEnv.createFirebaseAuthClient(app);
    }
  `,
  'virtual:react-hook-shim': `
    export function useState(init) {
      return globalThis.__authTestEnv.react.useState(init);
    }
    export function useEffect(fn, deps) {
      return globalThis.__authTestEnv.react.useEffect(fn, deps);
    }
    export function useCallback(fn, deps) {
      return globalThis.__authTestEnv.react.useCallback(fn, deps);
    }
    export function useRef(init) {
      return globalThis.__authTestEnv.react.useRef(init);
    }
  `,
};

function createStubPlugin() {
  const firebaseConfigPath = path.resolve(PROJECT_ROOT, 'src/services/firebaseConfig.ts').replaceAll('\\', '/');
  const firebaseAuthClientPath = path.resolve(PROJECT_ROOT, 'src/services/firebaseAuthClient.ts').replaceAll('\\', '/');
  const useAdminAuthPath = path.resolve(PROJECT_ROOT, 'src/hooks/useAdminAuth.ts').replaceAll('\\', '/');

  return {
    name: 'auth-lazy-test-stubs',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id === 'firebase/app') return '\0virtual:firebase-app';
      if (id === 'firebase/firestore') return '\0virtual:firebase-firestore';
      if (id === 'firebase/app-check') return '\0virtual:firebase-app-check';
      if (id === './firebaseAuthClient' && importer?.replaceAll('\\', '/') === firebaseConfigPath) {
        return '\0virtual:firebase-auth-client';
      }
      if (id === firebaseAuthClientPath) return '\0virtual:firebase-auth-client';
      if (id === 'react' && importer?.replaceAll('\\', '/') === useAdminAuthPath) {
        return '\0virtual:react-hook-shim';
      }
      if (id === 'react' && importer?.replaceAll('\\', '/').includes('/src/hooks/useAdminShortcut.ts')) {
        return '\0virtual:react-hook-shim';
      }
      return null;
    },
    load(id) {
      if (id.startsWith('\0')) {
        const key = id.slice(1);
        if (key === 'virtual:firebase-auth-client') {
          return `
            export function createFirebaseAuthClient(app) {
              return globalThis.__authTestEnv.createFirebaseAuthClient(app);
            }
          `;
        }
        if (key in STUB_MODULES) return STUB_MODULES[key];
      }
      return null;
    },
    transform(code, id) {
      if (id.replaceAll('\\', '/') === firebaseConfigPath) {
        // Intercept only the dynamic import of ./firebaseAuthClient so each test
        // can simulate latency, network failures, and retry behavior deterministically.
        return code.replace(
          "import('./firebaseAuthClient')",
          'globalThis.__authTestEnv.loadAuthClientModule()'
        );
      }
      return null;
    },
  };
}

function createFakeLocalStorage(initial = {}, throwOnAccess = false) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem(key) {
      if (throwOnAccess) throw new DOMException('Blocked', 'SecurityError');
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      if (throwOnAccess) throw new DOMException('Blocked', 'SecurityError');
      store.set(key, String(value));
    },
    removeItem(key) {
      if (throwOnAccess) throw new DOMException('Blocked', 'SecurityError');
      store.delete(key);
    },
  };
}

function createFakeWindow({ search = '', hostname = 'app.example.com', localStorage }) {
  const listeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;

  const win = {
    location: { search, hostname },
    localStorage,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) || [])]) {
        fn(event);
      }
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    __listeners: listeners,
    __timers: timers,
    __listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
    __flushTimeouts() {
      const pending = [...timers.values()];
      timers.clear();
      for (const t of pending) t.fn();
    },
  };
  return win;
}

function createHookRunner(hookFn) {
  let states = [];
  let refs = [];
  let callbacks = [];
  let effects = [];
  let cleanups = [];
  let sIdx = 0;
  let rIdx = 0;
  let cIdx = 0;
  let eIdx = 0;
  let lastResult;
  let mounted = true;
  let needsRender = false;
  let isRendering = false;

  const depsChanged = (prev, next) => {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    return prev.some((v, i) => !Object.is(v, next[i]));
  };

  const reactShim = {
    useState(init) {
      const idx = sIdx++;
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (val) => {
        if (!mounted) return;
        const nextVal = typeof val === 'function' ? val(states[idx]) : val;
        if (!Object.is(states[idx], nextVal)) {
          states[idx] = nextVal;
          needsRender = true;
          if (!isRendering) {
            queueMicrotask(() => {
              if (mounted && needsRender) render();
            });
          }
        }
      };
      return [states[idx], setState];
    },
    useRef(init) {
      const idx = rIdx++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useCallback(fn, deps) {
      const idx = cIdx++;
      if (!callbacks[idx] || depsChanged(callbacks[idx].deps, deps)) {
        callbacks[idx] = { fn, deps };
      }
      return callbacks[idx].fn;
    },
    useEffect(fn, deps) {
      const idx = eIdx++;
      effects.push({ idx, fn, deps });
    },
  };

  function runEffects(pendingEffects) {
    for (const eff of pendingEffects) {
      const prev = cleanups[eff.idx];
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        const cleanup = eff.fn();
        cleanups[eff.idx] = { deps: eff.deps, cleanup };
      }
    }
  }

  function render() {
    if (!mounted) return lastResult;
    let guard = 0;
    do {
      needsRender = false;
      isRendering = true;
      sIdx = 0;
      rIdx = 0;
      cIdx = 0;
      eIdx = 0;
      effects = [];
      lastResult = hookFn();
      isRendering = false;
      runEffects(effects);
      guard++;
    } while (needsRender && guard < 15);
    return lastResult;
  }

  function unmount() {
    mounted = false;
    for (const entry of cleanups) {
      if (typeof entry?.cleanup === 'function') entry.cleanup();
    }
    cleanups = [];
  }

  return {
    reactShim,
    render,
    unmount,
    getResult: () => lastResult,
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

let tempDir;
let firebaseConfigBundleUrl;
let useAdminAuthBundleUrl;
let testSeq = 0;

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-auth-tests-'));

  const defineEnv = {
    'import.meta.env.VITE_FIREBASE_API_KEY': JSON.stringify('test-api-key-valid'),
    'import.meta.env.VITE_FIREBASE_PROJECT_ID': JSON.stringify('test-project-id'),
    'import.meta.env.VITE_ADMIN_EMAIL': JSON.stringify('admin@example.com'),
    'import.meta.env.DEV': JSON.stringify(false),
  };

  const fcBuild = await build({
    root: PROJECT_ROOT,
    configFile: false,
    logLevel: 'silent',
    define: defineEnv,
    plugins: [createStubPlugin()],
    build: {
      write: false,
      minify: false,
      lib: {
        entry: path.resolve(PROJECT_ROOT, 'src/services/firebaseConfig.ts'),
        formats: ['es'],
        fileName: 'firebaseConfig',
      },
    },
  });

  const fcCode = fcBuild[0].output.find((o) => o.type === 'chunk').code;
  const fcFile = path.join(tempDir, 'firebaseConfig.mjs');
  await fs.writeFile(fcFile, fcCode, 'utf8');
  firebaseConfigBundleUrl = pathToFileURL(fcFile).href;

  const hookBuild = await build({
    root: PROJECT_ROOT,
    configFile: false,
    logLevel: 'silent',
    define: defineEnv,
    plugins: [createStubPlugin()],
    build: {
      write: false,
      minify: false,
      lib: {
        entry: path.resolve(PROJECT_ROOT, 'src/hooks/useAdminAuth.ts'),
        formats: ['es'],
        fileName: 'useAdminAuth',
      },
    },
  });

  const hookCode = hookBuild[0].output.find((o) => o.type === 'chunk').code;
  const hookFile = path.join(tempDir, 'useAdminAuth.mjs');
  await fs.writeFile(hookFile, hookCode, 'utf8');
  useAdminAuthBundleUrl = pathToFileURL(hookFile).href;
});

after(async () => {
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

function setupEnv({
  initialStorage = {},
  throwOnStorage = false,
  search = '',
  loadShouldFail = false,
  initialAuthUser = null,
  claimsByUid = {},
} = {}) {
  const localStorage = createFakeLocalStorage(initialStorage, throwOnStorage);
  const win = createFakeWindow({ search, localStorage });

  let loadCalls = 0;
  let createClientCalls = 0;
  let onAuthStateChangedCalls = 0;
  let authStateListeners = new Set();
  let failNextLoad = loadShouldFail;
  let shouldFailSignOut = false;

  const authInstance = { currentUser: initialAuthUser };

  const env = {
    localStorage,
    win,
    firebaseApp: {
      initializeApp: (config) => ({ config }),
    },
    firestore: {
      initializeFirestore: (app, options) => ({ app, options }),
    },
    loadAuthClientModule: async () => {
      loadCalls++;
      if (failNextLoad) {
        failNextLoad = false;
        throw new Error('Network chunk load error');
      }
      return {
        createFirebaseAuthClient: (app) => env.createFirebaseAuthClient(app),
      };
    },
    createFirebaseAuthClient: () => {
      createClientCalls++;
      return {
        auth: authInstance,
        signInWithEmailAndPassword: async (_auth, email, password) => {
          if (password !== 'secret') {
            const err = new Error('Invalid');
            err.code = 'auth/invalid-credential';
            throw err;
          }
          const user = { uid: 'admin-1', email, isAnonymous: false };
          authInstance.currentUser = user;
          for (const entry of authStateListeners) {
            await entry.next(user);
          }
          return { user };
        },
        signOut: async () => {
          if (shouldFailSignOut) throw new Error('SignOut network error');
          authInstance.currentUser = null;
          for (const entry of authStateListeners) {
            await entry.next(null);
          }
        },
        onAuthStateChanged: (_auth, next, error) => {
          onAuthStateChangedCalls++;
          const entry = { next, error };
          authStateListeners.add(entry);
          queueMicrotask(() => {
            if (authStateListeners.has(entry)) {
              void next(authInstance.currentUser);
            }
          });
          return () => authStateListeners.delete(entry);
        },
        getIdTokenResult: async (user) => ({
          claims: claimsByUid[user.uid] ?? {},
        }),
      };
    },
    setFailNextLoad(val) {
      failNextLoad = val;
    },
    setFailSignOut(val) {
      shouldFailSignOut = val;
    },
    async emitAuthChange(user) {
      authInstance.currentUser = user;
      for (const entry of authStateListeners) {
        await entry.next(user);
      }
    },
    emitStorageChange(newValue, key = AUTH_HINT_KEY) {
      if (newValue === null) localStorage.store.delete(key);
      else localStorage.store.set(key, newValue);
      win.dispatchEvent({
        type: 'storage',
        key,
        newValue,
        storageArea: localStorage,
      });
    },
    emitOnline() {
      win.dispatchEvent({ type: 'online' });
    },
    getStats() {
      return {
        loadCalls,
        createClientCalls,
        onAuthStateChangedCalls,
        storageListeners: win.__listenerCount('storage'),
        onlineListeners: win.__listenerCount('online'),
      };
    },
  };

  globalThis.window = win;
  globalThis.__authTestEnv = env;
  return env;
}

async function importFreshFirebaseConfig() {
  return import(`${firebaseConfigBundleUrl}?t=${++testSeq}`);
}

async function importFreshUseAdminAuth() {
  return import(`${useAdminAuthBundleUrl}?t=${++testSeq}`);
}

describe('Firebase Auth Lazy Loading (firebaseConfig.ts)', () => {
  it('1. Migración inicial sin marcador: carga Auth y guarda no-session si no hay usuario', async () => {
    const env = setupEnv({ initialStorage: {}, initialAuthUser: null });
    const fc = await importFreshFirebaseConfig();

    const events = [];
    const unsub = fc.subscribeToAuthState((user, isAdmin) => events.push({ user, isAdmin }));

    assert.equal(fc.isFirebaseReady(), true, 'Firestore debe estar disponible sin esperar a Auth');
    await flushMicrotasks(12);

    assert.equal(env.getStats().loadCalls, 1);
    assert.equal(env.getStats().createClientCalls, 1);
    assert.equal(env.localStorage.store.get(AUTH_HINT_KEY), 'no-session');
    assert.equal(fc.isCurrentUserAdmin(), false);
    assert.deepEqual(events, [{ user: null, isAdmin: false }]);

    unsub();
    assert.equal(env.getStats().storageListeners, 0);
    assert.equal(env.getStats().onlineListeners, 0);
  });

  it('2. Segunda visita con no-session: no descarga Firebase Auth y Firestore sigue listo', async () => {
    const env = setupEnv({ initialStorage: { [AUTH_HINT_KEY]: 'no-session' } });
    const fc = await importFreshFirebaseConfig();

    assert.equal(fc.shouldAutoLoadAuth(), false);
    const unsub = fc.subscribeToAuthState(() => {});
    await flushMicrotasks(8);

    assert.equal(fc.isFirebaseReady(), true);
    assert.equal(env.getStats().loadCalls, 0);
    assert.equal(env.getStats().createClientCalls, 0);
    assert.equal(fc.isCurrentUserAdmin(), false);
    assert.equal(fc.isUserAuthenticated(), false);

    unsub();
  });

  it('3. Restauración automática de sesión administrativa válida (y migración sin marcador)', async () => {
    const adminUser = { uid: 'admin-1', email: 'other-admin@example.com', isAnonymous: false };
    const env = setupEnv({
      initialStorage: {},
      initialAuthUser: adminUser,
      claimsByUid: { 'admin-1': { admin: true } },
    });
    const fc = await importFreshFirebaseConfig();

    const received = [];
    const unsub = fc.subscribeToAuthState((user, isAdmin) => received.push({ uid: user?.uid ?? null, isAdmin }));
    await flushMicrotasks(12);

    assert.equal(env.localStorage.store.get(AUTH_HINT_KEY), 'authenticated');
    assert.equal(fc.isUserAuthenticated(), true);
    assert.equal(fc.isCurrentUserAdmin(), true);
    assert.equal(fc.getCurrentUserEmail(), 'other-admin@example.com');
    assert.deepEqual(received, [{ uid: 'admin-1', isAdmin: true }]);

    unsub();
  });

  it('3b. Marcador falsificado authenticated sin sesión real NO concede permisos y corrige a no-session', async () => {
    const env = setupEnv({
      initialStorage: { [AUTH_HINT_KEY]: 'authenticated' },
      initialAuthUser: null,
    });
    const fc = await importFreshFirebaseConfig();

    const unsub = fc.subscribeToAuthState(() => {});
    assert.equal(fc.isCurrentUserAdmin(), false, 'Nunca debe autorizar por el marcador');
    await flushMicrotasks(12);

    assert.equal(env.getStats().loadCalls, 1);
    assert.equal(fc.isCurrentUserAdmin(), false);
    assert.equal(env.localStorage.store.get(AUTH_HINT_KEY), 'no-session');

    unsub();
  });

  it('4. Login en otra pestaña (storage -> authenticated): carga Auth y valida permisos reales', async () => {
    const adminUser = { uid: 'admin-2', email: 'admin@example.com', isAnonymous: false };
    const env = setupEnv({
      initialStorage: { [AUTH_HINT_KEY]: 'no-session' },
      initialAuthUser: null,
      claimsByUid: { 'admin-2': { admin: true } },
    });
    const fc = await importFreshFirebaseConfig();

    const received = [];
    const unsub = fc.subscribeToAuthState((user, isAdmin) => received.push({ uid: user?.uid ?? null, isAdmin }));
    await flushMicrotasks(8);
    assert.equal(env.getStats().loadCalls, 0);

    // Simular que la pestaña B ya autenticó e hizo commit del marcador
    await env.emitAuthChange(adminUser); // Sin listener activo en A aún
    env.emitStorageChange('authenticated');

    // Antes de que Auth cargue y valide, A NO debe tener privilegios
    assert.equal(fc.isCurrentUserAdmin(), false);

    await flushMicrotasks(12);
    assert.equal(env.getStats().loadCalls, 1);
    assert.equal(fc.isCurrentUserAdmin(), true);
    assert.deepEqual(received, [{ uid: 'admin-2', isAdmin: true }]);

    unsub();
  });

  it('5. Logout en otra pestaña (storage -> no-session): revoca permisos inmediatamente', async () => {
    const adminUser = { uid: 'admin-1', email: 'admin@example.com', isAnonymous: false };
    const env = setupEnv({
      initialStorage: { [AUTH_HINT_KEY]: 'authenticated' },
      initialAuthUser: adminUser,
      claimsByUid: { 'admin-1': { admin: true } },
    });
    const fc = await importFreshFirebaseConfig();

    const received = [];
    const unsub = fc.subscribeToAuthState((user, isAdmin) => received.push({ uid: user?.uid ?? null, isAdmin }));
    await flushMicrotasks(12);
    assert.equal(fc.isCurrentUserAdmin(), true);

    env.emitStorageChange('no-session');
    // Revocación inmediata síncrona (fail-closed)
    assert.equal(fc.isCurrentUserAdmin(), false);
    assert.equal(fc.isUserAuthenticated(), false);
    assert.equal(fc.getCurrentUserEmail(), null);
    assert.deepEqual(received.at(-1), { uid: null, isAdmin: false });

    unsub();
  });

  it('6. Fallo de red al inicializar conserva pending, no bloquea Firestore y reintenta en online', async () => {
    const adminUser = { uid: 'admin-1', email: 'admin@example.com', isAnonymous: false };
    const env = setupEnv({
      initialStorage: {},
      loadShouldFail: true,
      initialAuthUser: adminUser,
      claimsByUid: { 'admin-1': { admin: true } },
    });
    const fc = await importFreshFirebaseConfig();

    const received = [];
    const unsub = fc.subscribeToAuthState((user, isAdmin) => received.push({ uid: user?.uid ?? null, isAdmin }));
    await flushMicrotasks(12);

    assert.equal(env.getStats().loadCalls, 1);
    assert.equal(fc.isFirebaseReady(), true, 'Firestore debe seguir operativo tras fallo de Auth');
    assert.equal(env.localStorage.store.get(AUTH_HINT_KEY), 'pending');
    assert.equal(fc.isCurrentUserAdmin(), false);
    assert.deepEqual(received.at(-1), { uid: null, isAdmin: false });

    // Recuperación de conexión
    env.emitOnline();
    await flushMicrotasks(12);

    assert.equal(env.getStats().loadCalls, 2);
    assert.equal(env.localStorage.store.get(AUTH_HINT_KEY), 'authenticated');
    assert.equal(fc.isCurrentUserAdmin(), true);
    assert.deepEqual(received.at(-1), { uid: 'admin-1', isAdmin: true });

    unsub();
  });

  it('6b. localStorage bloqueado: fail-closed y permite carga bajo demanda', async () => {
    const env = setupEnv({
      throwOnStorage: true,
      initialAuthUser: { uid: 'admin-1', email: 'admin@example.com', isAnonymous: false },
      claimsByUid: { 'admin-1': { admin: true } },
    });
    const fc = await importFreshFirebaseConfig();

    assert.equal(fc.shouldAutoLoadAuth(), false);
    const unsub = fc.subscribeToAuthState(() => {});
    await flushMicrotasks(8);
    assert.equal(env.getStats().loadCalls, 0);

    // Carga explícita bajo demanda
    await fc.ensureAuthInitialized();
    await flushMicrotasks(12);
    assert.equal(env.getStats().loadCalls, 1);
    assert.equal(fc.isCurrentUserAdmin(), true);

    unsub();
  });

  it('8a. Múltiples suscriptores y desmontaje no duplican listeners ni suscripciones', async () => {
    const env = setupEnv({ initialStorage: {} });
    const fc = await importFreshFirebaseConfig();

    const u1 = fc.subscribeToAuthState(() => {});
    const u2 = fc.subscribeToAuthState(() => {});
    assert.equal(env.getStats().storageListeners, 1);
    assert.equal(env.getStats().onlineListeners, 1);
    await flushMicrotasks(12);

    assert.equal(env.getStats().loadCalls, 1);
    assert.equal(env.getStats().onAuthStateChangedCalls, 1);

    u1();
    assert.equal(env.getStats().storageListeners, 1);
    assert.equal(env.getStats().onlineListeners, 1);

    u2();
    assert.equal(env.getStats().storageListeners, 0);
    assert.equal(env.getStats().onlineListeners, 0);
  });
});

describe('useAdminAuth.ts (?admin=true, StrictMode y desmontaje)', () => {
  it('7. Con ?admin=true y sesión válida previa, NO abre el modal de PIN', async () => {
    const adminUser = { uid: 'admin-1', email: 'admin@example.com', isAnonymous: false };
    const env = setupEnv({
      search: '?admin=true',
      initialStorage: { [AUTH_HINT_KEY]: 'authenticated' },
      initialAuthUser: adminUser,
      claimsByUid: { 'admin-1': { admin: true } },
    });
    const mod = await importFreshUseAdminAuth();

    const runner = createHookRunner(() =>
      mod.useAdminAuth({
        isImportingRef: { current: false },
        setIsEditMode: () => {},
      })
    );
    env.react = runner.reactShim;

    runner.render();
    assert.equal(runner.getResult().showPinModal, false, 'Debe esperar resolución inicial antes de abrir el modal');

    await flushMicrotasks(15);
    runner.render();

    assert.equal(runner.getResult().adminAccess.isAdmin, true);
    assert.equal(runner.getResult().showPinModal, false, 'No debe abrir el PIN tras restaurar sesión admin');

    runner.unmount();
  });

  it('7b. Con ?admin=true y fallo de inicialización, abre el modal sin bloquear indefinidamente', async () => {
    const env = setupEnv({
      search: '?admin=true',
      initialStorage: { [AUTH_HINT_KEY]: 'pending' },
      loadShouldFail: true,
    });
    const mod = await importFreshUseAdminAuth();

    const runner = createHookRunner(() =>
      mod.useAdminAuth({
        isImportingRef: { current: false },
        setIsEditMode: () => {},
      })
    );
    env.react = runner.reactShim;

    runner.render();
    assert.equal(runner.getResult().showPinModal, false);

    await flushMicrotasks(15);
    runner.render();

    assert.equal(runner.getResult().adminAccess.isAdmin, false);
    assert.equal(runner.getResult().showPinModal, true);

    runner.unmount();
  });

  it('7c. Si el modal está abierto y se restaura sesión admin, se cierra y resuelve promesa con true', async () => {
    const adminUser = { uid: 'admin-1', email: 'admin@example.com', isAnonymous: false };
    const env = setupEnv({
      initialStorage: { [AUTH_HINT_KEY]: 'no-session' },
      initialAuthUser: null,
      claimsByUid: { 'admin-1': { admin: true } },
    });
    const mod = await importFreshUseAdminAuth();

    const runner = createHookRunner(() =>
      mod.useAdminAuth({
        isImportingRef: { current: false },
        setIsEditMode: () => {},
      })
    );
    env.react = runner.reactShim;

    runner.render();
    const unlockPromise = runner.getResult().requestAdminUnlockViaModal(true);
    runner.render();
    assert.equal(runner.getResult().showPinModal, true);

    await flushMicrotasks(10);
    await env.emitAuthChange(adminUser);
    await flushMicrotasks(15);
    runner.render();

    const resolvedValue = await unlockPromise;
    assert.equal(resolvedValue, true);
    assert.equal(runner.getResult().showPinModal, false);

    runner.unmount();
  });

  it('8b. Ciclo mount -> unmount -> mount (StrictMode) no duplica listeners y resuelve promesa al desmontar', async () => {
    const env = setupEnv({
      initialStorage: {},
      initialAuthUser: null,
    });
    const mod = await importFreshUseAdminAuth();

    const makeRunner = () =>
      createHookRunner(() =>
        mod.useAdminAuth({
          isImportingRef: { current: false },
          setIsEditMode: () => {},
        })
      );

    // Primer montaje (StrictMode)
    const r1 = makeRunner();
    env.react = r1.reactShim;
    r1.render();
    assert.equal(env.getStats().storageListeners, 1);
    assert.equal(env.getStats().onlineListeners, 1);

    const pendingPromise = r1.getResult().requestAdminUnlockViaModal(true);
    r1.unmount();
    assert.equal(await pendingPromise, false, 'La promesa pendiente debe resolverse con false al desmontar');
    assert.equal(env.getStats().storageListeners, 0);
    assert.equal(env.getStats().onlineListeners, 0);

    // Segundo montaje (StrictMode)
    const r2 = makeRunner();
    env.react = r2.reactShim;
    r2.render();
    assert.equal(env.getStats().storageListeners, 1);
    assert.equal(env.getStats().onlineListeners, 1);
    await flushMicrotasks(15);

    assert.equal(env.getStats().loadCalls, 1, 'No debe descargar Auth dos veces');
    assert.equal(env.getStats().onAuthStateChangedCalls, 1, 'No debe suscribirse dos veces');

    r2.unmount();
    assert.equal(env.getStats().storageListeners, 0);
    assert.equal(env.getStats().onlineListeners, 0);
  });
});
