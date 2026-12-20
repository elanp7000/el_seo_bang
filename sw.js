const CACHE_NAME = "el-seobang-v47";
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
   정적 호스팅이라 서버가 없으므로 여기서 가로채 임시 저장하고 톡방으로 보낸다. */
async function handleShareTarget(request) {
  const scope = self.registration.scope;
  const metaUrl = new URL("./share-data/meta.json", scope).toString();
  try {
    const form = await request.formData();
    const title = String(form.get("title") || "");
    const text = String(form.get("text") || "");
    const url = String(form.get("url") || "");
    const files = form.getAll("files").filter((f) => f && typeof f === "object" && f.size > 0);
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
  return Response.redirect(new URL("./?tab=chat&share=1", scope).toString(), 303);
}

self.addEventListener("fetch", (event) => {
  if (event.request.method === "POST") {
    let p = "";
    try { p = new URL(event.request.url).pathname; } catch (e) {}
    if (p.endsWith("/share")) {
      event.respondWith(handleShareTarget(event.request));
    }
    return;
  }
  if (event.request.method !== "GET" || !event.request.url.startsWith(self.location.origin)) {
    return;
  }
  // 🔄 버전 확인용 파일은 절대 캐시하지 않고 항상 네트워크에서 새로 받는다.
  let reqPath = "";
  try {
    reqPath = new URL(event.request.url).pathname;
  } catch (e) {
    reqPath = "";
  }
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
  event.waitUntil((async () => {
    try {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of wins) {
        if ("focus" in c) {
          await c.focus();
          c.postMessage({ type: isTodo ? "open-todos" : "open-chat" });
          return;
        }
      }
    } catch (e) {}
    if (self.clients.openWindow) await self.clients.openWindow(target);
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
