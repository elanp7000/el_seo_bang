const CACHE_NAME = "el-seobang-v65";
const SHARE_CACHE = "esb-share-v1";
const ASSETS = ["./", "./index.html", "./manifest.json", "./icon-192.png", "./icon-512.png", "./assets/banner-orb.jpg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== SHARE_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

/* ===== 📤 공유 대상(Web Share Target) =====
   휴대전화 공유 목록에서 엘서방을 고르면 POST ./share 로 들어온다.
   GitHub Pages 같은 정적 호스팅은 POST를 받으면 405 Not Allowed를 내므로
   서비스워커가 여기서 가로채 공유 내용을 임시 저장한 뒤 톡방으로 넘긴다. */
async function handleShareTarget(request) {
  const scope = self.registration.scope;
  const metaUrl = new URL("./share-data/meta.json", scope).toString();
  try {
    let title = "";
    let text = "";
    let url = "";
    let files = [];
    if (request.method === "POST") {
      const form = await request.formData();
      title = String(form.get("title") || "");
      text = String(form.get("text") || "");
      url = String(form.get("url") || "");
      files = form.getAll("files").filter((f) => f && typeof f === "object" && f.size > 0);
    } else {
      // 주소로 실려 온 공유 내용(./share?title=...&url=...)
      const sp = new URL(request.url).searchParams;
      title = String(sp.get("title") || "");
      text = String(sp.get("text") || "");
      url = String(sp.get("url") || "");
    }
    const cache = await caches.open(SHARE_CACHE);
    // 이전에 남은 공유 내용이 있으면 먼저 비운다.
    const oldKeys = await cache.keys();
    await Promise.all(oldKeys.map((k) => cache.delete(k)));
    const meta = { title, text, url, files: [], at: Date.now() };
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const key = new URL("./share-data/file-" + i, scope).toString();
      await cache.put(key, new Response(f, {
        headers: {
          "Content-Type": f.type || "application/octet-stream",
          "X-File-Name": encodeURIComponent(f.name || ("shared-" + i)),
        },
      }));
      meta.files.push({ key, name: f.name || ("shared-" + i), type: f.type || "application/octet-stream", size: f.size || 0 });
    }
    await cache.put(metaUrl, new Response(JSON.stringify(meta), {
      headers: { "Content-Type": "application/json" },
    }));
  } catch (e) {
    // 저장에 실패해도 앱은 열어 준다. 앱 쪽에서 안내한다.
    try {
      const cache = await caches.open(SHARE_CACHE);
      await cache.put(metaUrl, new Response(JSON.stringify({ error: true, files: [] }), {
        headers: { "Content-Type": "application/json" },
      }));
    } catch (e2) {}
  }
  // 303으로 돌려보내면 앱이 GET ./?tab=tasks&share=1 로 열려 임시 저장을 꺼내 할일 탭의 메모 칸에 채운다.
  // (v65: 톡방 탭 제거 — 공유 내용을 톡이 아니라 할일 탭 메모로 받는다. 예전 ?tab=chat도 앱이 홈으로 안전하게 돌린다.)
  return Response.redirect(new URL("./?tab=tasks&share=1", scope).toString(), 303);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  let reqPath = "";
  try {
    reqPath = new URL(req.url).pathname;
  } catch (e) {
    reqPath = "";
  }
  // 공유 대상(POST ./share, 또는 주소로 들어온 GET ./share)은 서비스워커가 직접 받는다.
  // 서비스워커가 가로채지 않으면 정적 호스팅이 POST를 거부해 405가 난다.
  if (req.url.startsWith(self.location.origin) && /\/share\/?$/.test(reqPath)) {
    if (req.method === "POST" || req.method === "GET") {
      // 처리 중 예기치 못한 오류가 나도 405 화면 대신 할일 탭으로 연다.
      event.respondWith(handleShareTarget(req).catch(() =>
        Response.redirect(new URL("./?tab=tasks&share=1", self.registration.scope).toString(), 303)
      ));
    }
    return;
  }
  if (req.method !== "GET" || !req.url.startsWith(self.location.origin)) {
    return;
  }
  // 🔄 버전 확인용 파일은 절대 캐시하지 않고 항상 네트워크에서 새로 받는다.
  if (reqPath.endsWith("/version.json")) {
    event.respondWith(fetch(event.request, { cache: "no-store" }));
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});

/* ===== 🔔 새 톡 알림 + 아이콘 배지 ===== */

const IDB_NAME = "esb_badge";
const IDB_STORE = "kv";
const NOTIFICATION_TAG = "esb-chat";
const TODO_NOTIFICATION_TAG = "esb-todo";

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  try {
    const db = await idbOpen();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    return null;
  }
}

async function idbSet(key, val) {
  try {
    const db = await idbOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {}
}

async function setBadgeCount(n) {
  const count = Number(n) || 0;
  await idbSet("unread", count);
  try {
    if (count > 0) {
      if (self.navigator && self.navigator.setAppBadge) await self.navigator.setAppBadge(count);
    } else if (self.navigator && self.navigator.clearAppBadge) {
      await self.navigator.clearAppBadge();
    }
  } catch (e) {}
}

async function closeChatNotifications() {
  try {
    const list = await self.registration.getNotifications({ tag: NOTIFICATION_TAG });
    list.forEach((n) => n.close());
  } catch (e) {}
}

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let payload = null;
    try {
      payload = event.data ? event.data.json() : null;
    } catch (e) {
      payload = null;
    }
    // ntfy.sh는 {subscription_id, message} 형태로 보낸다.
    const msg = payload && (payload.message || payload);
    const isChat = !!msg && (!msg.event || msg.event === "message");
    if (!isChat) return;

    // 🔔 알림 설정 확인용 테스트 알림: 배지·안 읽음 수는 건드리지 않고 알림만 띄운다.
    if (msg.test) {
      try {
        let testTarget = "./?tab=chat";
        if (msg.click) {
          try { testTarget = new URL(msg.click, self.location.origin).toString(); } catch (e) {}
        }
        await self.registration.showNotification(msg.title || "🔔 엘서방 알림", {
          body: msg.message || "새 톡이 오면 이렇게 알려 드려요.",
          icon: "./icon-192.png",
          badge: "./icon-192.png",
          tag: "esb-test",
          renotify: true,
          data: { url: testTarget },
        });
      } catch (e) {}
      return;
    }

    // ✅ 할 일 알림이면 보낸 제목·내용 그대로 띄우고, 톡 배지(안 읽은 수)는 건드리지 않는다.
    const isTodo = !!msg && ((msg.click && String(msg.click).indexOf("tab=todos") !== -1)
      || (msg.title && String(msg.title).indexOf("할 일") !== -1));
    if (isTodo) {
      let todoTarget = "./?tab=todos";
      if (msg.click) {
        try {
          const u = new URL(msg.click, self.location.origin);
          u.searchParams.set("tab", "todos");
          todoTarget = u.toString();
        } catch (e) {}
      }
      try {
        await self.registration.showNotification(msg.title || "✅ 할 일 알림", {
          body: msg.message || "챙겨야 할 일이 있어요",
          icon: "./icon-192.png",
          badge: "./icon-192.png",
          tag: TODO_NOTIFICATION_TAG,
          renotify: true,
          vibrate: [200, 100, 200],
          data: { url: todoTarget, tab: "todos" },
        });
      } catch (e) {}
      try {
        const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        wins.forEach((c) => c.postMessage({ type: "todo-push" }));
      } catch (e) {}
      return;
    }

    let target = "./?tab=chat";
    let exact = 0;
    if (msg.click) {
      try {
        const u = new URL(msg.click, self.location.origin);
        u.searchParams.set("tab", "chat");
        target = u.toString();
        exact = Number(u.searchParams.get("n") || 0) || 0;
      } catch (e) {}
    }

    // 앱의 톡방을 보고 있으면 소리 없이 조용히 알린다.
    const chatVisible = (await idbGet("chatVisible")) === true;

    try {
      await self.registration.showNotification("엘서방", {
        body: "새 톡이 왔어요 💌",
        icon: "./icon-192.png",
        badge: "./icon-192.png",
        tag: NOTIFICATION_TAG,
        renotify: !chatVisible,
        silent: chatVisible,
        vibrate: chatVisible ? undefined : [200, 100, 200],
        data: { url: target },
      });
    } catch (e) {}

    const prev = Number(await idbGet("unread")) || 0;
    const next = exact > 0 ? exact : prev + 1;
    await setBadgeCount(next);

    try {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      wins.forEach((c) => c.postMessage({ type: "chat-push" }));
    } catch (e) {}
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const target = data.url || "./?tab=chat";
  const isTodo = data.tab === "todos" || String(target).indexOf("tab=todos") !== -1;
  const msgType = isTodo ? "open-todos" : "open-chat";
  event.waitUntil((async () => {
    let wins = [];
    try {
      wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    } catch (e) {
      wins = [];
    }
    for (const c of wins) {
      // 탭 이동 메시지를 먼저 보내고 창을 앞으로 가져온다.
      try { c.postMessage({ type: msgType }); } catch (e) {}
      try { if ("focus" in c) await c.focus(); } catch (e) {}
      return;
    }
    if (self.clients.openWindow) {
      try { await self.clients.openWindow(target); } catch (e) {}
    }
  })());
});

self.addEventListener("message", (event) => {
  const d = event.data || {};
  if (d.type === "badge") {
    event.waitUntil((async () => {
      await idbSet("chatVisible", d.chatVisible === true);
      await setBadgeCount(d.count);
    })());
  } else if (d.type === "clear") {
    event.waitUntil((async () => {
      await setBadgeCount(0);
      await closeChatNotifications();
    })());
  } else if (d.type === "SKIP_WAITING") {
    // 🔄 앱 업데이트 버튼이 새 서비스워커로 바로 넘어가도록 한다.
    self.skipWaiting();
  }
});
