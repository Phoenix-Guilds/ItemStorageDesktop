import { createClient } from "@supabase/supabase-js";
import CryptoJS from "crypto-js";
import imageCompression from "browser-image-compression";
import kolobokLicenseUrl from "./assets/kolobok/Copyright_en.txt?url";
import wowLogoUrl from "./assets/wow-logo.svg?url";
import {
  CHAT_SESSION_EXPIRY_MS,
  CHAT_SESSION_KEY,
  SUPABASE_ANON_KEY,
  SUPABASE_URL,
} from "./chat-config.js";

const SOUND_SETTINGS_KEY = "chat_sound_settings";
const WOW_STATUS_ENABLED_KEY = "chat_wow_status_enabled";
const DEFAULT_CHAT_ROOM_ID = "general";
const PRESENCE_OFFLINE_GRACE_MS = 3000;
const PRESENCE_RECONNECT_GRACE_MS = 5000;
const MAIN_PRESENCE_SESSION_KEY_PREFIX = "chat-main-presence-active:";
const SOUND_DB_NAME = "item-storage-chat-sounds";
const SOUND_DB_STORE = "sounds";
const soundPresetAssets = import.meta.glob("./assets/sounds/*/incoming_chat_message.mp3", {
  eager: true,
  query: "?url",
  import: "default",
});
const roomEventSoundAssets = import.meta.glob("./assets/sounds/room_events/*.mp3", {
  eager: true,
  query: "?url",
  import: "default",
});
const soundPresets = [...new Set([
  "Default",
  "ICQ",
  "Skype",
  ...Object.keys(soundPresetAssets)
    .map((path) => path.match(/^\.\/assets\/sounds\/([^/]+)\/incoming_chat_message\.mp3$/)?.[1])
    .filter((name) => name && name !== "Custom"),
])].sort((left, right) => {
  if (left === "Default") return -1;
  if (right === "Default") return 1;
  return left.localeCompare(right);
});
const kolobokAssets = import.meta.glob("./assets/kolobok/**/*.gif", {
  eager: true,
  query: "?url",
  import: "default",
});
const kolobokCategoryLabels = {
  he_and_she: "Он и она",
  madhouse: "Палата №6",
  other: "Другие",
  personal: "Персональные",
  remake: "Ремейки",
  rpg: "RPG",
  sport: "Спорт",
  standart: "Стандартные",
};
const kolobokSmiles = Object.entries(kolobokAssets).map(([path, url]) => {
  const match = path.match(/^\.\/assets\/kolobok\/([^/]+)\/([^/]+)\.gif$/);
  if (!match) return null;
  const [, category, name] = match;
  return {
    category,
    name,
    title: name.replace(/[_-]+/g, " "),
    url,
    token: `[[kolobok:${category}/${name}]]`,
  };
}).filter(Boolean).sort((left, right) =>
  (kolobokCategoryLabels[left.category] || left.category).localeCompare(kolobokCategoryLabels[right.category] || right.category)
    || left.name.localeCompare(right.name));
const kolobokByToken = new Map(kolobokSmiles.map((smile) => [smile.token, smile]));
const kolobokUsageStorageKey = "chat_kolobok_usage";
const defaultFrequentKolobokTokens = [
  "[[kolobok:standart/smile3]]",
  "[[kolobok:standart/wink3]]",
  "[[kolobok:standart/clapping]]",
  "[[kolobok:he_and_she/girl_smile]]",
  "[[kolobok:madhouse/wacko]]",
  "[[kolobok:other/heart]]",
  "[[kolobok:remake/lol]]",
  "[[kolobok:rpg/wizard]]",
  "[[kolobok:sport/fans]]",
  "[[kolobok:personal/pooh_lol]]",
];

const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const presenceClientId = crypto.randomUUID();
const byId = (id) => document.getElementById(id);
const messageInput = byId("chat-message-input");
const messageList = byId("chat-messages");
const historyPanel = byId("chat-history");
const chatScrollButton = byId("chat-scroll-bottom");
const authGate = byId("chat-auth-gate");
const roomForm = byId("chat-room-form");
const personalForm = byId("chat-personal-form");
const passwordResetForm = byId("chat-password-reset-form");
const adminResetForm = byId("chat-admin-reset-form");
const selectedFiles = [];
const typingUsers = new Map();
const pendingMessageSubmissions = new Map();
const avatarCache = new Map();
const linkPreviewRequests = new Map();
const replyPreviewRequests = new Map();
let emojiPickerModulePromise = null;

let myNick = "";
let masterKey = "";
let currentUser = null;
let activeRoomId = DEFAULT_CHAT_ROOM_ID;
let roomViewGeneration = 0;
let chatRooms = [];
const roomViewCache = new Map();
let joinedRoomIds = new Set([DEFAULT_CHAT_ROOM_ID]);
let roomMemberIds = new Map();
let unreadRoomIds = new Set();
const notifiedMessageIds = new Set();
let pendingLogin = null;
let oldestTimestamp = null;
let latestMessageTimestamp = null;
let historyLoading = false;
let historyComplete = false;
let replyToId = null;
let editingId = null;
let editingMedia = [];
let typingChannel = null;
let mainPresenceChannel = null;
let mainPresenceSubscribed = false;
let mainPresenceInitialized = false;
let mainPresenceInitialEnterUserId = null;
let suppressInitialMainPresenceEnter = false;
let mainPresenceReconnectTimer = null;
let mainPresenceUsers = new Map();
let pendingMainPresenceEvents = new Map();
let recentMainPresenceEvents = new Map();
let typingPresenceSubscribed = false;
let roomPresenceChannels = new Map();
let roomPresenceSubscribedIds = new Set();
let roomPresenceTrackedIds = new Set();
let typingSendTimer = null;
let realtimeChannels = [];
let avatarDraft = "";
let reactionPickerRequestId = 0;
let messagePollTimer = null;
let messagePollInFlight = false;
let messagePollErrorReported = false;
let messageSendInFlight = false;
let realtimeStatusLogged = false;
let shouldStickToLatest = true;
let replyNavigationActive = false;
let replyNavigationToken = 0;
let messageSizeObserver = null;
let messageReadObserver = null;
let messageReadFlushTimer = null;
let messageReadSummaryFlushTimer = null;
let messageReadWriteInFlight = false;
let messageReadSummaryInFlight = false;
let messageReadWriteErrorReported = false;
let messageReadSummaryErrorReported = false;
const pendingReadMessageIds = new Set();
const submittedReadMessageIds = new Set();
const pendingReadSummaryIds = new Set();
const loadedReadSummaryIds = new Set();
const ownReadMessageIds = new Set();
const messageReadReceipts = new Map();
let chatScrollButtonVisible = false;
let composerSavedRange = null;
let chatUsers = [];
let profileCharacterDraft = [];
let onlineUserIds = new Set();
let wowUserIds = new Set();
let chatUsersLoadError = false;
let wowGameRunning = false;
let wowPresenceTracked = false;
let wowGamePollTimer = null;
let muteCountdownTimer = null;
let imageViewerNaturalSize = null;
let imageViewerFitScale = 1;
let imageViewerScale = 1;
let imageViewerReturnFocus = null;
let appExitInProgress = false;

function logChat(message) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) {
    console.info(`[CHAT] ${message}`);
    return;
  }
  invoke("log_chat_event", { message }).catch((error) => {
    console.warn("Не удалось записать событие чата в логи:", error);
  });
}

function updateChatScrollButton() {
  const remaining = Math.max(0, latestMessageScrollTop() - messageList.scrollTop);
  if (!chatScrollButtonVisible && remaining >= 600) {
    chatScrollButtonVisible = true;
    chatScrollButton.hidden = false;
  } else if (chatScrollButtonVisible && remaining <= 200) {
    chatScrollButtonVisible = false;
    chatScrollButton.hidden = true;
  }
}

function latestMessageScrollTop() {
  const lastMessage = messageList.querySelector(".chat-message:last-of-type");
  const maxScrollTop = Math.max(0, messageList.scrollHeight - messageList.clientHeight);
  if (!lastMessage || lastMessage.offsetHeight <= messageList.clientHeight) return maxScrollTop;

  const containerTop = messageList.getBoundingClientRect().top;
  const messageTop = lastMessage.getBoundingClientRect().top;
  return Math.max(0, Math.min(maxScrollTop, messageList.scrollTop + messageTop - containerTop));
}

function isNearLatestPosition() {
  return Math.abs(messageList.scrollTop - latestMessageScrollTop()) < 80;
}

function scrollToLatest(behavior = "auto") {
  if (replyNavigationActive) return;
  shouldStickToLatest = true;
  const scroll = () => {
    if (shouldStickToLatest) {
      messageList.scrollTo({ top: latestMessageScrollTop(), behavior });
      updateChatScrollButton();
      clearUnreadIfAtLatest();
      if (!window.IntersectionObserver) scanVisibleMessagesForReads();
    }
  };
  window.requestAnimationFrame(scroll);
  window.requestAnimationFrame(() => window.requestAnimationFrame(scroll));
}

function isChatAtLatest() {
  return Boolean(currentUser)
    && byId("chat-view").classList.contains("is-active")
    && !messageList.hidden
    && !document.hidden
    && document.hasFocus()
    && isNearLatestPosition();
}

function updateUnreadIndicator(unread, atLatest = isChatAtLatest()) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  invoke("set_chat_unread", { unread, atLatest }).catch((error) => {
    console.warn("Не удалось обновить индикатор новых сообщений:", error);
  });
}

function clearUnreadIfAtLatest() {
  if (!isChatAtLatest()) return;
  unreadRoomIds.delete(activeRoomId);
  renderRoomTabs();
  updateUnreadIndicator(unreadRoomIds.size > 0);
}

function renderChatUsers() {
  const list = byId("chat-users-list");
  if (!list) return;

  const onlineCount = chatUsers.reduce((count, user) => count + (onlineUserIds.has(String(user.id)) ? 1 : 0), 0);
  byId("chat-users-count").textContent = `Всего: ${chatUsers.length} · онлайн: ${onlineCount}`;
  byId("chat-users-toggle-count").textContent = `${onlineCount} / ${chatUsers.length}`;

  if (chatUsersLoadError) {
    list.replaceChildren();
    const error = document.createElement("div");
    error.className = "chat-users-empty";
    error.textContent = "Не удалось загрузить список пользователей.";
    list.append(error);
    return;
  }

  const query = byId("chat-users-search").value.trim().toLocaleLowerCase("ru-RU");
  const filtered = chatUsers
    .filter((user) => !query || user.username.toLocaleLowerCase("ru-RU").includes(query))
    .sort((left, right) => {
      const blockedDifference = Number(Boolean(left.is_banned)) - Number(Boolean(right.is_banned));
      const onlineDifference = Number(onlineUserIds.has(String(right.id))) - Number(onlineUserIds.has(String(left.id)));
      return blockedDifference
        || onlineDifference
        || left.username.localeCompare(right.username, "ru", { sensitivity: "base" });
    });

  list.replaceChildren();
  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "chat-users-empty";
    empty.textContent = query ? "Пользователи не найдены." : "Пока нет зарегистрированных пользователей.";
    list.append(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  filtered.forEach((user) => {
    const isOnline = onlineUserIds.has(String(user.id));
    const row = document.createElement("div");
    row.className = "chat-user-row";
    row.setAttribute("role", "listitem");
    row.classList.toggle("is-banned", Boolean(user.is_banned));

    const avatar = document.createElement("img");
    avatar.className = "chat-user-list-avatar";
    avatar.alt = "";
    const fallbackAvatar = makeAvatarUrl(user.username);
    avatar.src = safeMediaUrl(user.avatar_url) || fallbackAvatar;
    avatar.addEventListener("error", () => {
      avatar.onerror = null;
      avatar.src = fallbackAvatar;
    }, { once: true });

    const details = document.createElement("span");
    details.className = "chat-user-row-details";
    const titleRow = document.createElement("span");
    titleRow.className = "chat-user-row-title";
    const name = document.createElement("span");
    name.className = `chat-user-row-name ${isOnline ? "is-online" : "is-offline"}`;
    name.textContent = user.username;
    const aboutTooltip = [];
    const displayName = String(user.display_name || "").trim();
    const guildCharacters = normalizeGuildCharacters(user.guild_characters);
    if (displayName) aboutTooltip.push(`Имя: ${displayName}`);
    if (guildCharacters.length) aboutTooltip.push(`Персонажи в гильдии: ${guildCharacters.join(", ")}`);
    if (!isOnline) {
      const lastOnlineAt = user.last_online_at ? new Date(user.last_online_at) : null;
      const lastOnlineLabel = lastOnlineAt && !Number.isNaN(lastOnlineAt.getTime())
        ? new Intl.DateTimeFormat("ru-RU", { dateStyle: "long", timeStyle: "medium" }).format(lastOnlineAt)
        : "неизвестно";
      aboutTooltip.push(`Последний раз онлайн: ${lastOnlineLabel}`);
    }
    if (wowUserIds.has(String(user.id))) aboutTooltip.push("Сейчас в игре: World of Warcraft");
    if (aboutTooltip.length) row.title = aboutTooltip.join("\n");
    titleRow.append(name);
    if (wowUserIds.has(String(user.id))) {
      const gameBadge = document.createElement("img");
      gameBadge.className = "chat-user-game-badge";
      gameBadge.src = wowLogoUrl;
      gameBadge.alt = "";
      gameBadge.setAttribute("aria-label", "Играет в World of Warcraft Retail");
      titleRow.append(gameBadge);
    }
    const status = document.createElement("span");
    status.className = "chat-user-row-status";
    status.classList.toggle("is-online", isOnline);
    status.textContent = user.is_banned
      ? "Заблокирован"
      : wowUserIds.has(String(user.id))
        ? "Сейчас в игре"
        : isOnline ? "Онлайн" : "Не в сети";
    details.append(titleRow, status);
    row.append(avatar, details);
    fragment.append(row);
  });
  list.append(fragment);
}

async function loadChatUsers() {
  chatUsersLoadError = false;
  byId("chat-users-list").innerHTML = '<div class="chat-users-empty">Загружаю список...</div>';
  try {
    const { data, error } = await client
      .from("profiles")
      .select("id, username, avatar_url, is_banned, display_name, guild_characters, last_online_at")
      .order("username", { ascending: true });
    if (error) throw error;
    chatUsers = (data || []).map((user) => ({
      ...user,
      id: String(user.id),
      username: String(user.username || "Участник"),
    }));
    if (currentUser && !chatUsers.some((user) => user.id === String(currentUser.id))) {
      chatUsers.push({
        id: String(currentUser.id),
        username: currentUser.username,
        avatar_url: currentUser.avatar_url,
        is_banned: currentUser.is_banned,
        display_name: currentUser.display_name,
        guild_characters: currentUser.guild_characters,
        last_online_at: currentUser.last_online_at,
      });
    }
  } catch (error) {
    chatUsers = [];
    chatUsersLoadError = true;
    logChat(`Не удалось загрузить список пользователей: ${error.message || error}`);
  }
  chatUsers.forEach((user) => {
    const avatar = safeMediaUrl(user.avatar_url);
    if (avatar) avatarCache.set(user.username.toLocaleLowerCase("ru-RU"), avatar);
  });
  refreshAllChatMessageAvatars();
  renderChatUsers();
}

function refreshChatMessageAvatars(container) {
  container.querySelectorAll(".chat-message[data-author-name]").forEach((message) => {
    const avatar = avatarCache.get(message.dataset.authorName.toLocaleLowerCase("ru-RU"));
    const image = message.querySelector(".chat-message-avatar");
    if (avatar && image) image.src = avatar;
  });
}

function refreshAllChatMessageAvatars() {
  refreshChatMessageAvatars(messageList);
  roomViewCache.forEach((cachedView) => refreshChatMessageAvatars(cachedView.messages));
}

function updateOnlineUsers() {
  const globalPresenceState = mainPresenceChannel?.presenceState?.() || {};
  const globalPresenceEntries = Object.entries(globalPresenceState)
    .filter(([, presences]) => Array.isArray(presences) && presences.length > 0);
  const globalOnlineUserIds = new Set(globalPresenceEntries.flatMap(([presenceKey, presences]) =>
    presences
      .map((presence) => String(presence?.user_id || presenceKey))
      .filter(Boolean)));
  const globalWowUserIds = new Set(globalPresenceEntries
    .filter(([, presences]) => presences.some((presence) => presence?.playing_wow === true))
    .flatMap(([presenceKey, presences]) => presences
      .filter((presence) => presence?.playing_wow === true)
      .map((presence) => String(presence?.user_id || presenceKey))
      .filter(Boolean)));
  if (currentUser && wowPresenceTracked) {
    globalOnlineUserIds.add(String(currentUser.id));
  }
  if (currentUser && wowPresenceTracked && wowGameRunning) {
    globalWowUserIds.add(String(currentUser.id));
  }

  if (activeRoomId === DEFAULT_CHAT_ROOM_ID) {
    onlineUserIds = globalOnlineUserIds;
    wowUserIds = globalWowUserIds;
  } else {
    const roomPresenceChannel = roomPresenceSubscribedIds.has(activeRoomId)
      ? roomPresenceChannels.get(activeRoomId)
      : null;
    const roomPresenceState = roomPresenceChannel?.presenceState?.() || {};
    const roomPresenceEntries = Object.entries(roomPresenceState)
      .filter(([, presences]) => Array.isArray(presences) && presences.length > 0);
    const roomOnlineUserIds = new Set(roomPresenceEntries.flatMap(([presenceKey, presences]) =>
      presences
        .map((presence) => String(presence?.user_id || presenceKey))
        .filter(Boolean)));
    const roomWowUserIds = new Set(roomPresenceEntries
      .filter(([, presences]) => presences.some((presence) => presence?.playing_wow === true))
      .flatMap(([presenceKey, presences]) => presences
        .filter((presence) => presence?.playing_wow === true)
        .map((presence) => String(presence?.user_id || presenceKey))
        .filter(Boolean)));
    if (currentUser && roomPresenceTrackedIds.has(activeRoomId)) {
      const currentUserId = String(currentUser.id);
      roomOnlineUserIds.add(currentUserId);
      if (wowGameRunning) roomWowUserIds.add(currentUserId);
    }
    const members = roomMemberIds.get(activeRoomId) || new Set();
    onlineUserIds = new Set([...roomOnlineUserIds].filter((userId) => members.has(userId)));
    wowUserIds = new Set([...roomWowUserIds].filter((userId) => members.has(userId)));
  }
  renderChatUsers();
}

function isWowStatusEnabled() {
  return localStorage.getItem(WOW_STATUS_ENABLED_KEY) !== "false";
}

async function refreshWowGamePresence(force = false) {
  const invoke = window.__TAURI__?.core?.invoke;
  const presenceChannels = [
    ...(mainPresenceSubscribed ? [{ roomId: null, channel: mainPresenceChannel }] : []),
    ...[...roomPresenceChannels]
      .filter(([roomId]) => roomPresenceSubscribedIds.has(roomId))
      .map(([roomId, channel]) => ({ roomId, channel })),
  ];
  if (!currentUser || !presenceChannels.length) return;

  const statusEnabled = isWowStatusEnabled();
  let detectedRunning = false;
  if (statusEnabled && invoke) {
    try {
      detectedRunning = Boolean(await invoke("is_wow_running"));
    } catch (error) {
      logChat(`Не удалось проверить процесс World of Warcraft: ${error.message || error}`);
    }
  }
  if (statusEnabled !== isWowStatusEnabled()) {
    void refreshWowGamePresence(true);
    return;
  }
  const isRunning = detectedRunning;
  try {
    const allChannelsTracked = presenceChannels.every(({ roomId }) =>
      roomId === null ? wowPresenceTracked : roomPresenceTrackedIds.has(roomId));
    if (!force && isRunning === wowGameRunning && allChannelsTracked) return;
    wowGameRunning = isRunning;
    updateOnlineUsers();
    const presence = {
      user_id: String(currentUser.id),
      username: myNick,
      client_id: presenceClientId,
    };
    if (statusEnabled) presence.playing_wow = isRunning;
    const trackStatuses = await Promise.all(presenceChannels.map(({ channel }) => channel.track(presence)));
    const mainChannelIndex = presenceChannels.findIndex(({ roomId }) => roomId === null);
    wowPresenceTracked = mainChannelIndex >= 0 && trackStatuses[mainChannelIndex] === "ok";
    for (const [index, { roomId }] of presenceChannels.entries()) {
      if (roomId === null) continue;
      if (trackStatuses[index] === "ok") roomPresenceTrackedIds.add(roomId);
      else roomPresenceTrackedIds.delete(roomId);
    }
    const failedStatus = trackStatuses.find((status) => status !== "ok");
    if (failedStatus) logChat(`Не удалось обновить статус World of Warcraft: ${failedStatus}.`);
    updateOnlineUsers();
  } catch (error) {
    wowPresenceTracked = false;
    roomPresenceTrackedIds.clear();
    updateOnlineUsers();
    logChat(`Не удалось проверить статус World of Warcraft: ${error.message || error}`);
  }
}

function observeMessageSize(message) {
  if (window.ResizeObserver) {
    if (!messageSizeObserver) {
      messageSizeObserver = new ResizeObserver(() => {
        if (shouldStickToLatest) messageList.scrollTop = latestMessageScrollTop();
        updateChatScrollButton();
      });
    }
    messageSizeObserver.observe(message);
  }
  observeMessageForReads(message);
}

function isChatVisibleAndFocused() {
  return Boolean(currentUser)
    && byId("chat-view").classList.contains("is-active")
    && !messageList.hidden
    && document.visibilityState === "visible"
    && document.hasFocus();
}

function observeMessageForReads(message) {
  if (!window.IntersectionObserver || message.classList.contains("chat-system-event")) return;
  if (!messageReadObserver) {
    messageReadObserver = new IntersectionObserver((entries) => {
      if (!isChatVisibleAndFocused()) return;
      entries.forEach((entry) => {
        if (entry.isIntersecting && entry.intersectionRatio > 0) {
          queueVisibleMessageRead(entry.target);
        }
      });
    }, { root: messageList, threshold: 0 });
  }
  messageReadObserver.observe(message);
}

function queueVisibleMessageRead(message) {
  if (!isChatVisibleAndFocused() || !message.isConnected || !messageList.contains(message)) return;
  if (message.classList.contains("is-own") && message.dataset.deliveryStatus === "sending") return;
  const messageId = String(message.dataset.messageId || "");
  if (!messageId) return;

  if (message.classList.contains("is-own")) {
    if (loadedReadSummaryIds.has(messageId) || pendingReadSummaryIds.has(messageId)) return;
    pendingReadSummaryIds.add(messageId);
    scheduleMessageReadSummaryFlush();
    return;
  }

  if (submittedReadMessageIds.has(messageId) || pendingReadMessageIds.has(messageId)) return;
  pendingReadMessageIds.add(messageId);
  scheduleMessageReadFlush();
}

function scheduleMessageReadFlush(delay = 350) {
  if (messageReadFlushTimer !== null) return;
  messageReadFlushTimer = window.setTimeout(() => {
    messageReadFlushTimer = null;
    void flushPendingMessageReads();
  }, delay);
}

async function flushPendingMessageReads() {
  if (
    messageReadWriteInFlight
    || !pendingReadMessageIds.size
    || !isChatVisibleAndFocused()
  ) return;

  const messageIds = [...pendingReadMessageIds].slice(0, 100);
  const profileId = currentUser.id;
  messageReadWriteInFlight = true;
  let retryDelay = 100;
  try {
    const { error } = await client.from("message_reads").upsert(
      messageIds.map((messageId) => ({ message_id: messageId, profile_id: profileId })),
      { onConflict: "message_id,profile_id", ignoreDuplicates: true },
    );
    if (error) throw error;
    messageIds.forEach((messageId) => {
      pendingReadMessageIds.delete(messageId);
      submittedReadMessageIds.add(messageId);
    });
    messageReadWriteErrorReported = false;
  } catch (error) {
    retryDelay = 5000;
    if (!messageReadWriteErrorReported) {
      logChat(`Не удалось сохранить отметки о прочтении: ${error.message || error}`);
      messageReadWriteErrorReported = true;
    }
  } finally {
    messageReadWriteInFlight = false;
    if (pendingReadMessageIds.size && isChatVisibleAndFocused()) {
      scheduleMessageReadFlush(retryDelay);
    }
  }
}

function scheduleMessageReadSummaryFlush(delay = 200) {
  if (messageReadSummaryFlushTimer !== null) return;
  messageReadSummaryFlushTimer = window.setTimeout(() => {
    messageReadSummaryFlushTimer = null;
    void flushPendingMessageReadSummaries();
  }, delay);
}

async function flushPendingMessageReadSummaries() {
  if (
    messageReadSummaryInFlight
    || !pendingReadSummaryIds.size
    || !isChatVisibleAndFocused()
  ) return;

  const messageIds = [...pendingReadSummaryIds].slice(0, 6);
  messageReadSummaryInFlight = true;
  let retryDelay = 100;
  try {
    const { data, error } = await client
      .from("message_reads")
      .select("message_id, profile_id, reader:profiles(username)")
      .in("message_id", messageIds);
    if (error) throw error;

    messageIds.forEach((messageId) => {
      pendingReadSummaryIds.delete(messageId);
      loadedReadSummaryIds.add(messageId);
    });
    (data || []).forEach((receipt) => {
      mergeMessageReadReceipt(
        receipt.message_id,
        receipt.profile_id,
        receipt.reader?.username || "Участник",
      );
    });
    messageReadSummaryErrorReported = false;
  } catch (error) {
    retryDelay = 5000;
    if (!messageReadSummaryErrorReported) {
      logChat(`Не удалось загрузить список прочитавших: ${error.message || error}`);
      messageReadSummaryErrorReported = true;
    }
  } finally {
    messageReadSummaryInFlight = false;
    if (pendingReadSummaryIds.size && isChatVisibleAndFocused()) {
      scheduleMessageReadSummaryFlush(retryDelay);
    }
  }
}

function mergeMessageReadReceipt(messageId, profileId, username) {
  const messageKey = String(messageId || "");
  const profileKey = String(profileId || "");
  if (!messageKey || !profileKey || !ownReadMessageIds.has(messageKey)) return;

  if (!messageReadReceipts.has(messageKey)) messageReadReceipts.set(messageKey, new Map());
  messageReadReceipts.get(messageKey).set(profileKey, String(username || "Участник"));
  const status = byId(`chat-message-${messageKey}`)?.querySelector(".chat-message-read-status");
  if (status) renderMessageReadStatus(status);
}

function renderMessageReadStatus(status) {
  if (status.dataset.deliveryStatus === "sending") {
    const clock = document.createElement("span");
    clock.className = "chat-message-send-clock";
    clock.setAttribute("aria-hidden", "true");
    status.replaceChildren(clock);
    status.title = "Ожидает подтверждения отправки";
    status.setAttribute("aria-label", "Сообщение отправляется");
    return;
  }

  const receipts = messageReadReceipts.get(String(status.dataset.messageId)) || new Map();
  const names = [...receipts.values()].sort((left, right) =>
    left.localeCompare(right, "ru", { sensitivity: "base" }));
  const checks = document.createElement("span");
  checks.className = `chat-message-delivery-checks${receipts.size ? " is-read" : ""}`;
  checks.setAttribute("aria-hidden", "true");
  const firstCheck = document.createElement("span");
  firstCheck.className = "chat-message-delivery-check";
  firstCheck.textContent = "✓";
  checks.append(firstCheck);
  if (receipts.size) {
    const secondCheck = document.createElement("span");
    secondCheck.className = "chat-message-delivery-check";
    secondCheck.textContent = "✓";
    checks.append(secondCheck);
  }
  status.replaceChildren(checks);
  status.title = receipts.size
    ? `Прочитали: ${receipts.size}\n${names.join(", ")}`
    : "Прочитали: 0\nОтправлено. Пока никто не прочитал.";
  status.setAttribute("aria-label", receipts.size
    ? `Прочитали ${receipts.size}: ${names.join(", ")}`
    : "Отправлено. Прочитали 0.");
}

function scanVisibleMessagesForReads() {
  if (!isChatVisibleAndFocused()) return;
  const bounds = messageList.getBoundingClientRect();
  const top = bounds.top + messageList.clientTop;
  const bottom = top + messageList.clientHeight;
  const left = bounds.left + messageList.clientLeft;
  const right = left + messageList.clientWidth;
  messageList.querySelectorAll(".chat-message:not(.chat-system-event)").forEach((message) => {
    const rect = message.getBoundingClientRect();
    if (rect.bottom > top && rect.top < bottom && rect.right > left && rect.left < right) {
      queueVisibleMessageRead(message);
    }
  });
  if (pendingReadMessageIds.size) scheduleMessageReadFlush();
  if (pendingReadSummaryIds.size) scheduleMessageReadSummaryFlush();
}

function forgetMessageReadState(messageId) {
  const key = String(messageId || "");
  if (!key) return;
  const message = byId(`chat-message-${key}`);
  if (message) messageReadObserver?.unobserve(message);
  ownReadMessageIds.delete(key);
  messageReadReceipts.delete(key);
  pendingReadMessageIds.delete(key);
  submittedReadMessageIds.delete(key);
  pendingReadSummaryIds.delete(key);
  loadedReadSummaryIds.delete(key);
}

function clearMessageReadState() {
  if (messageReadFlushTimer !== null) window.clearTimeout(messageReadFlushTimer);
  if (messageReadSummaryFlushTimer !== null) window.clearTimeout(messageReadSummaryFlushTimer);
  messageReadFlushTimer = null;
  messageReadSummaryFlushTimer = null;
  messageReadObserver?.disconnect();
  messageReadObserver = null;
  pendingReadMessageIds.clear();
  submittedReadMessageIds.clear();
  pendingReadSummaryIds.clear();
  loadedReadSummaryIds.clear();
  ownReadMessageIds.clear();
  messageReadReceipts.clear();
}

function loadEmojiPicker() {
  if (!emojiPickerModulePromise) {
    emojiPickerModulePromise = Promise.all([
      import("emoji-mart"),
      import("@emoji-mart/data"),
    ]).then(([emojiMart, emojiDataModule]) => ({
      Picker: emojiMart.Picker,
      data: emojiDataModule.default,
    })).catch((error) => {
      emojiPickerModulePromise = null;
      throw error;
    });
  }
  return emojiPickerModulePromise;
}

function setConnectionStatus(text, isConnected = false) {
  const status = byId("chat-connection-status");
  status.textContent = text;
  status.classList.toggle("is-connected", isConnected);
}

function setAuthError(message = "") {
  byId("chat-auth-error").textContent = message;
}

function setFormBusy(form, busy) {
  form.querySelectorAll("button, input").forEach((control) => {
    control.disabled = busy;
  });
}

function hashPassword(value) {
  return CryptoJS.SHA256(value).toString();
}

function saveSession() {
  localStorage.setItem(CHAT_SESSION_KEY, JSON.stringify({
    key: masterKey,
    nick: myNick,
    user: currentUser,
    timestamp: Date.now(),
  }));
}

function showPersonalStep() {
  roomForm.hidden = true;
  personalForm.hidden = false;
  byId("chat-auth-title").textContent = "Личный аккаунт";
  byId("chat-auth-description").textContent = "Введите свой логин и личный пароль.";
  byId("chat-nickname").focus();
  setAuthError("");
}

roomForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  setAuthError("");
  setFormBusy(roomForm, true);

  const roomPassword = byId("chat-room-password").value;

  try {
    logChat("Проверка соединения и общего пароля комнаты.");
    const { data: settings, error: settingsError } = await client
      .from("chat_settings")
      .select("password_hash, encrypted_master_key")
      .single();

    if (settingsError) {
      logChat(`Ошибка соединения с Supabase: ${settingsError.message}`);
      throw new Error("Не удалось связаться с чатом. Проверьте подключение.");
    }
    logChat("Соединение с Supabase установлено; параметры комнаты загружены.");
    if (hashPassword(roomPassword) !== settings.password_hash) {
      logChat("Общий пароль комнаты не прошел проверку.");
      throw new Error("Неверный общий пароль чата.");
    }

    const decryptedKey = CryptoJS.AES.decrypt(settings.encrypted_master_key, roomPassword)
      .toString(CryptoJS.enc.Utf8);
    if (!decryptedKey) throw new Error("Не удалось открыть ключ шифрования чата.");

    pendingLogin = { masterKey: decryptedKey };
    byId("chat-room-password").value = "";
    showPersonalStep();
  } catch (error) {
    logChat(`Ошибка первого этапа авторизации: ${error.message}`);
    setAuthError(error.message || "Не удалось выполнить вход.");
  } finally {
    setFormBusy(roomForm, false);
  }
});

personalForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!pendingLogin) return;

  setAuthError("");
  setFormBusy(personalForm, true);
  const nickname = byId("chat-nickname").value.trim();
  const password = byId("chat-personal-password").value;

  try {
    if (!nickname) throw new Error("Введите личный логин.");
    if (!password) throw new Error("Введите личный пароль.");

    logChat("Проверка личного профиля.");
    const { data: existingProfile, error: profileError } = await client
      .from("profiles")
      .select("*")
      .eq("username", nickname)
      .maybeSingle();
    if (profileError) throw new Error("Не удалось проверить личный аккаунт.");
    if (existingProfile?.is_banned) throw new Error("Доступ к чату для этого аккаунта закрыт.");

    if (existingProfile) {
      if (hashPassword(password) !== existingProfile.password_hash) {
        throw new Error("Неверный личный пароль.");
      }
      currentUser = existingProfile;
    } else {
      const { data: profile, error } = await client
        .from("profiles")
        .insert({
          username: nickname,
          password_hash: hashPassword(password),
          avatar_url: `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(nickname)}`,
        })
        .select()
        .single();

      if (error) {
        if (error.code === "23505") throw new Error("Этот ник уже занят. Вернитесь и войдите в аккаунт.");
        throw new Error("Не удалось создать профиль.");
      }
      currentUser = profile;
    }

    myNick = currentUser.username;
    masterKey = pendingLogin.masterKey;
    pendingLogin = null;
    saveSession();
    logChat("Личная авторизация успешна; загружаю историю и подключаю Realtime.");
    await enterChat();
  } catch (error) {
    logChat(`Ошибка личной авторизации: ${error.message}`);
    setAuthError(error.message || "Не удалось выполнить вход.");
  } finally {
    setFormBusy(personalForm, false);
  }
});

passwordResetForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!pendingLogin) return;

  setAuthError("");
  setFormBusy(passwordResetForm, true);
  const username = byId("chat-reset-nickname").value.trim();
  const code = byId("chat-reset-code").value.trim().toUpperCase();
  const password = byId("chat-reset-new-password").value;

  try {
    if (!username || !code) throw new Error("Введите логин и код восстановления.");
    if (password.length < 8) throw new Error("Новый пароль должен содержать не менее 8 символов.");

    const { error } = await client.functions.invoke("chat-password-reset", {
      body: { action: "consume", username, code, newPassword: password },
    });
    if (error) throw new Error("Не удалось подтвердить код. Проверьте его и срок действия.");

    byId("chat-nickname").value = username;
    byId("chat-personal-password").value = "";
    passwordResetForm.reset();
    passwordResetForm.hidden = true;
    personalForm.hidden = false;
    byId("chat-auth-description").textContent = "Пароль обновлен. Войдите с новым паролем.";
    byId("chat-personal-password").focus();
  } catch (error) {
    setAuthError(error.message || "Не удалось сбросить пароль.");
  } finally {
    setFormBusy(passwordResetForm, false);
  }
});

adminResetForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentUser) return;

  byId("chat-admin-reset-error").textContent = "";
  setFormBusy(adminResetForm, true);
  byId("chat-admin-reset-result").textContent = "";

  try {
    const username = byId("chat-admin-reset-nickname").value.trim();
    const adminSecret = byId("chat-admin-reset-secret").value;
    if (!username || !adminSecret) throw new Error("Введите логин и секрет администратора.");

    const { data, error } = await client.functions.invoke("chat-password-reset", {
      body: { action: "issue", username, adminSecret },
    });
    if (error || !data?.code) throw new Error("Не удалось выдать код. Проверьте секрет и логин.");
    byId("chat-admin-reset-result").textContent = `Код для ${username}: ${data.code} (действует 15 минут)`;
    byId("chat-admin-reset-secret").value = "";
  } catch (error) {
    byId("chat-admin-reset-error").textContent = error.message || "Не удалось выдать код.";
  } finally {
    setFormBusy(adminResetForm, false);
  }
});

byId("chat-open-admin-reset").addEventListener("click", () => {
  adminResetForm.reset();
  byId("chat-admin-reset-error").textContent = "";
  byId("chat-admin-reset-result").textContent = "";
  byId("chat-open-admin-reset").hidden = true;
  adminResetForm.hidden = false;
  byId("chat-admin-reset-nickname").focus();
});

byId("chat-admin-reset-cancel").addEventListener("click", () => {
  adminResetForm.reset();
  adminResetForm.hidden = true;
  byId("chat-open-admin-reset").hidden = false;
  byId("chat-admin-reset-error").textContent = "";
  byId("chat-admin-reset-result").textContent = "";
});

byId("chat-forgot-password").addEventListener("click", () => {
  byId("chat-reset-nickname").value = byId("chat-nickname").value.trim();
  personalForm.hidden = true;
  passwordResetForm.hidden = false;
  byId("chat-auth-title").textContent = "Восстановление пароля";
  byId("chat-auth-description").textContent = "Введите логин, код восстановления и новый пароль.";
  setAuthError("");
  byId("chat-reset-code").focus();
});

byId("chat-reset-back").addEventListener("click", () => {
  byId("chat-nickname").value = byId("chat-reset-nickname").value.trim();
  passwordResetForm.reset();
  passwordResetForm.hidden = true;
  personalForm.hidden = false;
  byId("chat-auth-title").textContent = "Личный аккаунт";
  byId("chat-auth-description").textContent = "Введите свой логин и личный пароль.";
  setAuthError("");
  byId("chat-nickname").focus();
});

byId("chat-back-to-room").addEventListener("click", () => {
  pendingLogin = null;
  personalForm.hidden = true;
  passwordResetForm.hidden = true;
  adminResetForm.hidden = true;
  passwordResetForm.reset();
  adminResetForm.reset();
  byId("chat-admin-reset-result").textContent = "";
  roomForm.hidden = false;
  byId("chat-auth-title").textContent = "Вход в чат гильдии";
  byId("chat-auth-description").textContent = "Сначала подтвердите доступ общим паролем чата.";
  byId("chat-nickname").value = "";
  byId("chat-personal-password").value = "";
  setAuthError("");
  byId("chat-room-password").focus();
});

async function restoreSession() {
  try {
    const raw = localStorage.getItem(CHAT_SESSION_KEY);
    if (!raw) return;
    logChat("Обнаружена сохраненная сессия; проверяю профиль.");
    const session = JSON.parse(raw);
    if (Date.now() - session.timestamp > CHAT_SESSION_EXPIRY_MS) {
      localStorage.removeItem(CHAT_SESSION_KEY);
      return;
    }

    myNick = session.nick;
    masterKey = session.key;
    currentUser = session.user;

    const { data: profile, error } = await client
      .from("profiles")
      .select("id, username, avatar_url, role, is_banned, display_name, guild_characters, last_online_at")
      .eq("id", currentUser.id)
      .maybeSingle();
    if (error) throw error;
    if (!profile || profile.is_banned) {
      localStorage.removeItem(CHAT_SESSION_KEY);
      myNick = "";
      masterKey = "";
      currentUser = null;
      setAuthError("Сессия завершена. Войдите в чат снова.");
      return;
    }
    currentUser = profile;
    myNick = profile.username;
    saveSession();
    logChat("Сохраненная сессия подтверждена.");
    await enterChat();
  } catch (error) {
    logChat(`Не удалось восстановить сессию: ${error.message || error}`);
    console.warn("Не удалось восстановить сессию чата:", error);
    localStorage.removeItem(CHAT_SESSION_KEY);
    setAuthError("Не удалось восстановить сессию. Войдите в чат снова.");
  }
}

async function loadRoomMemberships() {
  const { data: memberships, error: membershipsError } = await client
    .from("chat_room_members")
    .select("room_id, profile_id");
  if (membershipsError) throw membershipsError;

  joinedRoomIds = new Set([
    DEFAULT_CHAT_ROOM_ID,
    ...(memberships || [])
      .filter((membership) => String(membership.profile_id) === String(currentUser.id))
      .map((membership) => membership.room_id),
  ]);
  roomMemberIds = new Map();
  for (const membership of memberships || []) {
    const roomId = String(membership.room_id);
    const members = roomMemberIds.get(roomId) || new Set();
    members.add(String(membership.profile_id));
    roomMemberIds.set(roomId, members);
  }
}

async function loadChatRooms() {
  const activeRoomBeforeRefresh = activeRoomId;
  const { data: rooms, error: roomsError } = await client
    .from("chat_rooms")
    .select("id, name, is_public, is_default, sort_order")
    .order("sort_order")
    .order("name");
  if (roomsError) throw roomsError;

  chatRooms = rooms || [];
  if (!chatRooms.some((room) => room.id === DEFAULT_CHAT_ROOM_ID && room.is_default)) {
    throw new Error("В Supabase не найдена основная комната. Примените миграцию chat rooms.");
  }

  await loadRoomMemberships();
  activeRoomId = joinedRoomIds.has(activeRoomBeforeRefresh)
    ? activeRoomBeforeRefresh
    : DEFAULT_CHAT_ROOM_ID;
  renderRoomTabs();
  updateOnlineUsers();
}

function renderRoomTabs() {
  const tabList = byId("chat-room-tabs");
  if (!tabList) return;
  tabList.replaceChildren();

  chatRooms
    .filter((room) => joinedRoomIds.has(room.id))
    .forEach((room) => {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "chat-room-tab";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(room.id === activeRoomId));
      tab.classList.toggle("is-active", room.id === activeRoomId);
      tab.textContent = room.name;
      if (unreadRoomIds.has(room.id)) {
        const unreadDot = document.createElement("span");
        unreadDot.className = "chat-room-unread-dot";
        unreadDot.setAttribute("aria-label", "Новые сообщения");
        tab.append(unreadDot);
      }
      tab.addEventListener("click", () => switchChatRoom(room.id));
      tabList.append(tab);
    });
}

function renderChatRoomsList() {
  const list = byId("chat-rooms-list");
  list.replaceChildren();
  const visibleRooms = chatRooms.filter((room) => room.is_public || joinedRoomIds.has(room.id));

  if (!visibleRooms.length) {
    const empty = document.createElement("p");
    empty.className = "chat-rooms-empty";
    empty.textContent = "Доступных комнат пока нет.";
    list.append(empty);
    return;
  }

  visibleRooms.forEach((room) => {
    const joined = joinedRoomIds.has(room.id);
    const row = document.createElement("div");
    row.className = "chat-room-list-row";
    const name = document.createElement("span");
    name.className = "chat-room-list-name";
    name.textContent = room.name;
    const actions = document.createElement("div");
    actions.className = "chat-room-list-actions";

    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "chat-secondary-button";
    openButton.textContent = joined ? "Открыть" : "Войти";
    openButton.addEventListener("click", async () => {
      if (!joined) {
        const { error } = await client.from("chat_room_members").upsert(
          { room_id: room.id, profile_id: currentUser.id },
          { onConflict: "room_id,profile_id" },
        );
        if (error) {
          showChatNotice(error.message || "Не удалось войти в комнату.");
          return;
        }
        joinedRoomIds.add(room.id);
        const members = roomMemberIds.get(room.id) || new Set();
        members.add(String(currentUser.id));
        roomMemberIds.set(room.id, members);
        await syncRoomPresenceChannels();
        updateOnlineUsers();
        await publishRoomEvent(room.id, "enter");
        playRoomEventSound("enter");
      }
      byId("chat-rooms-modal").hidden = true;
      await switchChatRoom(room.id);
    });
    actions.append(openButton);

    if (joined && room.id !== DEFAULT_CHAT_ROOM_ID) {
      const leaveButton = document.createElement("button");
      leaveButton.type = "button";
      leaveButton.className = "chat-secondary-button";
      leaveButton.textContent = "Выйти";
      leaveButton.addEventListener("click", async () => {
        const { error } = await client
          .from("chat_room_members")
          .delete()
          .eq("room_id", room.id)
          .eq("profile_id", currentUser.id);
        if (error) {
          showChatNotice(error.message || "Не удалось выйти из комнаты.");
          return;
        }
        joinedRoomIds.delete(room.id);
        roomMemberIds.get(room.id)?.delete(String(currentUser.id));
        await syncRoomPresenceChannels();
        updateOnlineUsers();
        unreadRoomIds.delete(room.id);
        await publishRoomEvent(room.id, "leave");
        playRoomEventSound("leave");
        if (activeRoomId === room.id) await switchChatRoom(DEFAULT_CHAT_ROOM_ID);
        renderRoomTabs();
        renderChatRoomsList();
        updateUnreadIndicator(unreadRoomIds.size > 0);
      });
      actions.append(leaveButton);
    }

    row.append(name, actions);
    list.append(row);
  });
}

async function openChatRooms() {
  try {
    await loadChatRooms();
    renderChatRoomsList();
    byId("chat-rooms-modal").hidden = false;
  } catch (error) {
    logChat(`Не удалось загрузить список комнат: ${error.message || error}`);
    showChatNotice("Не удалось загрузить комнаты. Проверьте применение миграции Supabase.");
  }
}

async function switchChatRoom(roomId) {
  const room = chatRooms.find((item) => item.id === roomId);
  if (!room || !joinedRoomIds.has(roomId) || roomId === activeRoomId) return;

  replyNavigationToken += 1;
  replyNavigationActive = false;

  roomViewGeneration += 1;
  const cachedCurrentView = {
    messages: document.createDocumentFragment(),
    oldestTimestamp,
    latestMessageTimestamp,
    historyComplete,
    scrollTop: messageList.scrollTop,
    shouldStickToLatest,
  };
  messageSizeObserver?.disconnect();
  messageSizeObserver = null;
  messageReadObserver?.disconnect();
  messageReadObserver = null;
  while (messageList.firstChild) cachedCurrentView.messages.append(messageList.firstChild);
  roomViewCache.set(activeRoomId, cachedCurrentView);

  activeRoomId = roomId;
  updateOnlineUsers();
  historyLoading = false;
  messagePollErrorReported = false;
  chatScrollButtonVisible = false;
  chatScrollButton.hidden = true;
  typingUsers.clear();
  clearComposeMode();
  document.getElementById("chat-heading").textContent = room.name;
  renderRoomTabs();
  updateTypingIndicator();
  connectTypingChannel();

  const cachedView = roomViewCache.get(roomId);
  if (cachedView) {
    roomViewCache.delete(roomId);
    oldestTimestamp = cachedView.oldestTimestamp;
    latestMessageTimestamp = cachedView.latestMessageTimestamp;
    historyComplete = cachedView.historyComplete;
    shouldStickToLatest = cachedView.shouldStickToLatest;
    messageList.append(cachedView.messages);
    messageList.scrollTop = cachedView.scrollTop;
    messageList.querySelectorAll(".chat-message-read-status").forEach((status) => {
      renderMessageReadStatus(status);
    });
    messageList.querySelectorAll(".chat-message").forEach(observeMessageSize);
    updateChatScrollButton();
    setConnectionStatus("Чат подключен", true);
    void pollLatestMessages();
    clearUnreadIfAtLatest();
    if (!window.IntersectionObserver) scanVisibleMessagesForReads();
    return;
  }

  oldestTimestamp = null;
  latestMessageTimestamp = null;
  historyComplete = false;
  shouldStickToLatest = true;
  messageList.replaceChildren();
  setConnectionStatus("Загрузка комнаты...");
  await loadHistory();
  scrollToLatest();
}

async function enterChat() {
  authGate.hidden = true;
  messageList.hidden = false;
  historyPanel.classList.add("is-ready");
  byId("chat-user-tools").hidden = false;
  byId("chat-users-panel").hidden = false;
  byId("chat-users-toggle").hidden = !byId("chat-content-layout").classList.contains("is-compact");
  messageInput.contentEditable = "true";
  messageInput.setAttribute("aria-disabled", "false");
  byId("chat-send-button").disabled = false;
  byId("chat-attach-button").disabled = false;
  byId("chat-emoji-button").disabled = false;
  byId("chat-user-name").textContent = currentUser.username;
  byId("chat-user-avatar").src = currentUser.avatar_url || makeAvatarUrl(currentUser.username);
  byId("chat-rooms-bar").hidden = false;
  updateMuteLabel();
  setConnectionStatus("Загрузка сообщений...");
  try {
    await loadChatRooms();
  } catch (error) {
    logChat(`Не удалось загрузить комнаты: ${error.message || error}`);
    setConnectionStatus("Комнаты недоступны");
    showChatNotice("Не удалось загрузить комнаты. Примените миграцию Supabase и повторите вход.");
    return;
  }
  await Promise.all([loadHistory(), loadChatUsers()]);
  scrollToLatest();
  connectRealtime();
  if (!messagePollTimer) {
     logChat("Резервная проверка новых сообщений запущена (интервал 30 секунд).");
     messagePollTimer = window.setInterval(pollLatestMessages, 30000);
  }
}

function messageDateKey(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatMessageDate(timestamp) {
  const date = new Date(timestamp);
  const today = new Date();
  if (messageDateKey(date) === messageDateKey(today)) return "Сегодня";

  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (messageDateKey(date) === messageDateKey(yesterday)) return "Вчера";

  const dayAndMonth = new Intl.DateTimeFormat("ru-RU", {
    day: "numeric",
    month: "long",
  }).format(date);
  return date.getFullYear() === today.getFullYear()
    ? dayAndMonth
    : `${dayAndMonth} ${date.getFullYear()}`;
}

function createDateSeparator(timestamp) {
  const separator = document.createElement("div");
  separator.className = "chat-date-separator";
  separator.dataset.dateKey = messageDateKey(timestamp);
  separator.textContent = formatMessageDate(timestamp);
  return separator;
}

function appendMessageWithDate(container, message, node, previousDateKey) {
  if (node.dataset.dateKey !== previousDateKey) {
    container.append(createDateSeparator(message.created_at));
  }
  container.append(node);
  return node.dataset.dateKey;
}

async function scrollToReplyMessage(messageId, roomId) {
  const generation = roomViewGeneration;
  const navigationToken = ++replyNavigationToken;
  replyNavigationActive = true;
  shouldStickToLatest = false;
  let waitingForScrollEnd = false;

  try {
    while (!byId(`chat-message-${messageId}`) && !historyComplete) {
      if (generation !== roomViewGeneration || roomId !== activeRoomId) return;
      if (historyLoading) {
        await new Promise((resolve) => window.setTimeout(resolve, 50));
        continue;
      }

      const previousOldestTimestamp = oldestTimestamp;
      await loadHistory(true);
      if (!historyComplete && oldestTimestamp === previousOldestTimestamp) return;
    }

    if (generation !== roomViewGeneration || roomId !== activeRoomId) return;
    const target = byId(`chat-message-${messageId}`);
    if (!target) return;

    const listRect = messageList.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const targetTop = messageList.scrollTop
      + targetRect.top
      - listRect.top
      - (messageList.clientHeight - targetRect.height) / 2;
    let releaseTimer;
    const finishNavigation = () => {
      window.clearTimeout(releaseTimer);
      messageList.removeEventListener("scrollend", finishNavigation);
      if (navigationToken !== replyNavigationToken) return;
      replyNavigationActive = false;
      shouldStickToLatest = isNearLatestPosition();
    };
    messageList.addEventListener("scrollend", finishNavigation, { once: true });
    releaseTimer = window.setTimeout(finishNavigation, 2000);
    messageList.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
    waitingForScrollEnd = true;
  } finally {
    if (!waitingForScrollEnd && navigationToken === replyNavigationToken) {
      replyNavigationActive = false;
    }
  }
}

async function loadHistory(older = false) {
  if (!currentUser || historyLoading || historyComplete) return;
  const roomId = activeRoomId;
  const generation = roomViewGeneration;
  historyLoading = true;
  const oldHeight = messageList.scrollHeight;

  try {
    if (!older) logChat("Загружаю последние сообщения.");
    let query = client
      .from("messages")
      .select("*, reactions(*), author_name:author")
      .eq("room_id", roomId)
      .order("created_at", { ascending: false })
      .limit(40);
    if (oldestTimestamp) query = query.lt("created_at", oldestTimestamp);

    const { data, error } = await query;
    if (error) throw error;
    if (generation !== roomViewGeneration || roomId !== activeRoomId) return;
    if (!data || data.length === 0) {
      historyComplete = true;
      if (!older) {
        logChat("История чата загружена: сообщений пока нет.");
        setConnectionStatus("Чат подключен", true);
      }
      return;
    }

    oldestTimestamp = data[data.length - 1].created_at;
    historyComplete = data.length < 40;
    const rows = data.slice().reverse();
    if (!older && rows.length) latestMessageTimestamp = rows[rows.length - 1].created_at;

    if (older) {
      const firstMessage = messageList.querySelector(".chat-message");
      const existingSeparator = firstMessage?.previousElementSibling;
      if (existingSeparator?.classList.contains("chat-date-separator")) {
        existingSeparator.remove();
      }
      const fragment = document.createDocumentFragment();
      let previousDateKey = null;
      const messageNodes = rows.map((message) => {
        const node = renderMessage(message);
        previousDateKey = appendMessageWithDate(fragment, message, node, previousDateKey);
        return node;
      });
      messageList.insertBefore(fragment, messageList.firstChild);
      messageNodes.forEach(observeMessageSize);
      messageList.scrollTop += messageList.scrollHeight - oldHeight;
    } else {
      let previousDateKey = null;
      rows.forEach((message) => {
        const node = renderMessage(message);
        previousDateKey = appendMessageWithDate(messageList, message, node, previousDateKey);
        observeMessageSize(node);
      });
      scrollToLatest();
    }
    logChat(older
      ? `Загружены предыдущие сообщения: ${data.length}.`
      : `Последние сообщения загружены: ${data.length}.`);
    setConnectionStatus("Чат подключен", true);
  } catch (error) {
    if (generation !== roomViewGeneration || roomId !== activeRoomId) return;
    logChat(`Ошибка загрузки истории: ${error.message || error}`);
    setConnectionStatus("Нет связи с чатом");
    if (!older) showChatNotice(error.message || "Не удалось загрузить сообщения.");
  } finally {
    if (generation === roomViewGeneration) historyLoading = false;
  }
}

function connectRealtime() {
  if (realtimeChannels.length) return;

  const messagesChannel = client
    .channel("messages_changes")
    .on("postgres_changes", { event: "*", schema: "public", table: "messages" }, async (change) => {
      const deletedMessage = change.eventType === "DELETE"
        ? byId(`chat-message-${change.old?.id}`)
        : null;
      const eventRoomId = change.new?.room_id
        || change.old?.room_id
        || (change.eventType === "DELETE" && deletedMessage
          ? deletedMessage.dataset.roomId
          : DEFAULT_CHAT_ROOM_ID);
      if (change.eventType === "DELETE") forgetMessageReadState(change.old?.id);
      if (
        change.eventType === "INSERT"
        && joinedRoomIds.has(eventRoomId)
        && isIncomingSystemEvent(change.new)
      ) {
        rememberMainPresenceEvent(change.new);
        playMessageNotificationOnce(change.new);
      }
      if (eventRoomId !== activeRoomId) {
        if (
          change.eventType === "INSERT"
          && joinedRoomIds.has(eventRoomId)
          && isIncomingChatNotification(change.new)
        ) {
          unreadRoomIds.add(eventRoomId);
          renderRoomTabs();
          playMessageNotificationOnce(change.new);
          updateUnreadIndicator(true, false);
        }
        return;
      }

      if (change.eventType === "DELETE") {
        const messageNode = byId(`chat-message-${change.old.id}`);
        const separator = messageNode?.previousElementSibling;
        messageNode?.remove();
        if (
          separator?.classList.contains("chat-date-separator")
          && separator.nextElementSibling?.dataset.dateKey !== separator.dataset.dateKey
        ) {
          separator.remove();
        }
        logChat("Сообщение удалено через Realtime.");
        return;
      }
      const { data, error } = await client
        .from("messages")
        .select("*, reactions(*), author_name:author")
        .eq("id", change.new.id)
        .eq("room_id", eventRoomId)
        .single();
      if (error || !data) {
        if (error) logChat(`Не удалось загрузить Realtime-сообщение: ${error.message}`);
        return;
      }
      if (activeRoomId !== eventRoomId) {
        if (change.eventType === "INSERT" && isIncomingChatNotification(data) && joinedRoomIds.has(eventRoomId)) {
          unreadRoomIds.add(eventRoomId);
          renderRoomTabs();
          playMessageNotificationOnce(data);
          updateUnreadIndicator(true, false);
        }
        return;
      }
      const wasAtLatest = change.eventType === "INSERT" && isChatAtLatest();
      const inserted = upsertMessage(data);
      if (change.eventType === "INSERT") {
        logChat("Новое сообщение получено через Realtime.");
        if (inserted && joinedRoomIds.has(eventRoomId) && isIncomingChatNotification(data)) {
          playMessageNotificationOnce(data);
          if (!wasAtLatest) unreadRoomIds.add(activeRoomId);
          renderRoomTabs();
          updateUnreadIndicator(unreadRoomIds.size > 0, !wasAtLatest);
        }
      } else {
        logChat("Сообщение обновлено через Realtime.");
      }
    })
    .subscribe((status) => {
      if (status === "SUBSCRIBED") {
        setConnectionStatus("Чат подключен", true);
        if (!realtimeStatusLogged) logChat("Realtime-подписка на сообщения установлена.");
        realtimeStatusLogged = true;
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        setConnectionStatus("Восстанавливаю связь...");
        if (realtimeStatusLogged) logChat(`Realtime сообщений: ${status}; включена резервная проверка.`);
        realtimeStatusLogged = false;
      }
    });

  const reactionsChannel = client
    .channel("reactions_changes")
    .on("postgres_changes", { event: "*", schema: "public", table: "reactions" }, async (change) => {
      const messageId = change.new?.message_id || change.old?.message_id;
      if (messageId) await refreshReactions(messageId);
    })
    .subscribe((status) => {
      if (status === "SUBSCRIBED") logChat("Realtime-подписка на реакции установлена.");
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") logChat(`Ошибка Realtime-канала реакций: ${status}.`);
    });

  const messageReadsChannel = client
    .channel("message_reads_changes")
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "message_reads" }, ({ new: receipt }) => {
      const profileId = String(receipt?.profile_id || "");
      const reader = chatUsers.find((user) => String(user.id) === profileId)
        || (currentUser && String(currentUser.id) === profileId ? currentUser : null);
      mergeMessageReadReceipt(receipt?.message_id, profileId, reader?.username || "Участник");
    })
    .subscribe((status) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        logChat(`Ошибка Realtime-канала прочтений: ${status}.`);
      }
    });

  const profilesChannel = client
    .channel("profiles_changes")
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "profiles" }, (change) => {
      const updatedProfile = change.new;
      if (!updatedProfile?.id) return;
      const listedProfile = chatUsers.find((user) => String(user.id) === String(updatedProfile.id));
      if (listedProfile) {
        Object.assign(listedProfile, {
          avatar_url: updatedProfile.avatar_url,
          display_name: updatedProfile.display_name,
          guild_characters: updatedProfile.guild_characters,
          last_online_at: updatedProfile.last_online_at,
        });
      }
      if (currentUser && String(currentUser.id) === String(updatedProfile.id)) {
        currentUser = { ...currentUser, ...updatedProfile };
        saveSession();
      }
      renderChatUsers();
    })
    .subscribe((status) => {
      if (status === "SUBSCRIBED") logChat("Realtime-подписка на изменения профилей установлена.");
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        logChat(`Ошибка Realtime-канала профилей: ${status}.`);
      }
    });

  const roomMembershipsChannel = client
    .channel("chat_room_members_changes")
    .on("postgres_changes", { event: "*", schema: "public", table: "chat_room_members" }, async () => {
      const previousRoomId = activeRoomId;
      try {
        await loadRoomMemberships();
        await syncRoomPresenceChannels();
        renderRoomTabs();
        updateOnlineUsers();
        if (!joinedRoomIds.has(previousRoomId)) {
          await switchChatRoom(DEFAULT_CHAT_ROOM_ID);
        }
      } catch (error) {
        logChat(`Не удалось обновить участников комнат: ${error.message || error}`);
      }
    })
    .subscribe((status) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        logChat(`Ошибка Realtime-канала участников комнат: ${status}.`);
      }
    });

  realtimeChannels = [messagesChannel, reactionsChannel, messageReadsChannel, profilesChannel, roomMembershipsChannel];
  connectMainPresenceChannel();
  void syncRoomPresenceChannels();
  connectTypingChannel();
}

function connectMainPresenceChannel() {
  if (mainPresenceChannel) return;
  suppressInitialMainPresenceEnter = sessionStorage.getItem(
    `${MAIN_PRESENCE_SESSION_KEY_PREFIX}${currentUser.id}`,
  ) === "true";
  mainPresenceChannel = client.channel("chat-global-presence", {
    config: { presence: { key: String(currentUser.id) } },
  });
  mainPresenceChannel
    .on("broadcast", { event: "typing" }, ({ payload }) => {
      if (activeRoomId !== DEFAULT_CHAT_ROOM_ID) return;
      const username = payload?.user;
      if (!username || username === myNick) return;
      typingUsers.set(username, Date.now());
      updateTypingIndicator();
      window.setTimeout(() => {
        if (Date.now() - (typingUsers.get(username) || 0) >= 3000) {
          typingUsers.delete(username);
          updateTypingIndicator();
        }
      }, 3100);
    })
    .on("presence", { event: "sync" }, () => {
      handleMainPresenceSync();
      updateOnlineUsers();
    })
    .subscribe((status) => {
      if (status === "SUBSCRIBED") {
        if (mainPresenceReconnectTimer) {
          window.clearTimeout(mainPresenceReconnectTimer);
          mainPresenceReconnectTimer = null;
        }
        mainPresenceSubscribed = true;
        if (activeRoomId === DEFAULT_CHAT_ROOM_ID) typingPresenceSubscribed = true;
        wowPresenceTracked = false;
        void refreshWowGamePresence(true);
        ensureWowGamePresencePolling();
        updateOnlineUsers();
        logChat("Realtime-подписка на присутствие главного чата установлена.");
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        mainPresenceSubscribed = false;
        if (activeRoomId === DEFAULT_CHAT_ROOM_ID) typingPresenceSubscribed = false;
        wowPresenceTracked = false;
        updateOnlineUsers();
        if (!mainPresenceReconnectTimer) {
          mainPresenceReconnectTimer = window.setTimeout(() => {
            mainPresenceReconnectTimer = null;
            if (mainPresenceSubscribed) return;
            mainPresenceInitialized = false;
            mainPresenceInitialEnterUserId = null;
            suppressInitialMainPresenceEnter = false;
            mainPresenceUsers.clear();
            const currentUserId = String(currentUser?.id || "");
            if (currentUserId) recentMainPresenceEvents.delete(`${currentUserId}:enter`);
          }, PRESENCE_RECONNECT_GRACE_MS);
        }
        logChat(`Ошибка Realtime-канала присутствия главного чата: ${status}.`);
      }
    });

  realtimeChannels.push(mainPresenceChannel);
}

function handleMainPresenceSync() {
  const presenceState = mainPresenceChannel?.presenceState?.() || {};
  const currentUsers = new Map();
  for (const [presenceKey, presences] of Object.entries(presenceState)) {
    if (!Array.isArray(presences) || !presences.length) continue;
    for (const presence of presences) {
      const userId = String(presence?.user_id || presenceKey);
      if (userId) currentUsers.set(userId, String(presence?.username || "Участник"));
    }
  }

  if (!mainPresenceInitialized) {
    mainPresenceUsers = currentUsers;
    mainPresenceInitialized = true;
    const currentUserId = String(currentUser?.id || "");
    if (
      currentUserId
      && currentUsers.has(currentUserId)
      && mainPresenceInitialEnterUserId !== currentUserId
    ) {
      mainPresenceInitialEnterUserId = currentUserId;
      if (shouldAnnounceInitialMainPresenceEnter(currentUserId)) {
        scheduleMainPresenceEvent("enter", currentUserId, currentUsers.get(currentUserId));
      }
    }
    return;
  }

  const previousUsers = mainPresenceUsers;
  mainPresenceUsers = currentUsers;
  const currentUserId = String(currentUser?.id || "");
  for (const [userId, username] of currentUsers) {
    if (previousUsers.has(userId) || userId !== currentUserId) continue;
    const pendingEvent = pendingMainPresenceEvents.get(userId);
    if (pendingEvent?.eventType === "leave") {
      window.clearTimeout(pendingEvent.timer);
      pendingMainPresenceEvents.delete(userId);
      continue;
    }
    if (!shouldAnnounceInitialMainPresenceEnter(userId)) continue;
    scheduleMainPresenceEvent("enter", userId, username);
  }
  for (const [userId, username] of previousUsers) {
    if (!currentUsers.has(userId)) scheduleMainPresenceEvent("leave", userId, username);
  }
}

function shouldAnnounceInitialMainPresenceEnter(userId) {
  const shouldAnnounce = !suppressInitialMainPresenceEnter;
  suppressInitialMainPresenceEnter = false;
  sessionStorage.setItem(`${MAIN_PRESENCE_SESSION_KEY_PREFIX}${userId}`, "true");
  return shouldAnnounce;
}

function getPresencePublisherId(presenceState) {
  return Object.values(presenceState)
    .flat()
    .map((presence) => presence?.client_id)
    .filter(Boolean)
    .sort()[0] || null;
}

function scheduleMainPresenceEvent(eventType, userId, username) {
  const pendingEvent = pendingMainPresenceEvents.get(userId);
  if (pendingEvent) window.clearTimeout(pendingEvent.timer);
  const eventKey = `${userId}:${eventType}`;
  const announcedUntil = recentMainPresenceEvents.get(eventKey) || 0;
  if (announcedUntil > Date.now()) {
    pendingMainPresenceEvents.delete(userId);
    return;
  }
  recentMainPresenceEvents.delete(eventKey);
  const timer = window.setTimeout(() => {
    pendingMainPresenceEvents.delete(userId);
    if (!mainPresenceInitialized) return;
    const presenceState = mainPresenceChannel?.presenceState?.() || {};
    const userIsOnline = Object.entries(presenceState).some(([presenceKey, presences]) =>
      Array.isArray(presences) && presences.some((presence) =>
        String(presence?.user_id || presenceKey) === userId));
    if ((eventType === "enter") !== userIsOnline) return;

    if (eventType === "enter") {
      const currentUserId = String(currentUser?.id || "");
      const ownClientIsOnline = Object.entries(presenceState).some(([presenceKey, presences]) =>
        Array.isArray(presences) && presences.some((presence) =>
          String(presence?.user_id || presenceKey) === userId
          && presence?.client_id === presenceClientId));
      if (currentUserId !== userId || !ownClientIsOnline) return;
    } else if (getPresencePublisherId(presenceState) !== presenceClientId) {
      return;
    }
    void publishRoomEvent(DEFAULT_CHAT_ROOM_ID, eventType, username, userId);
  }, eventType === "leave" ? PRESENCE_OFFLINE_GRACE_MS : 500);
  pendingMainPresenceEvents.set(userId, { timer, eventType });
}

function rememberMainPresenceEvent(message) {
  if (message?.room_id !== DEFAULT_CHAT_ROOM_ID) return;
  let content;
  try {
    content = decryptMessage(message.payload);
  } catch {
    return;
  }
  if (!["enter", "leave"].includes(content.systemEvent)) return;
  const userId = String(content.systemEventUserId || "");
  if (!userId) return;

  const now = Date.now();
  for (const [key, expiresAt] of recentMainPresenceEvents) {
    if (expiresAt <= now) recentMainPresenceEvents.delete(key);
  }
  recentMainPresenceEvents.set(`${userId}:${content.systemEvent}`, now + 10000);

  const pendingEvent = pendingMainPresenceEvents.get(userId);
  if (pendingEvent?.eventType === content.systemEvent) {
    window.clearTimeout(pendingEvent.timer);
    pendingMainPresenceEvents.delete(userId);
  }
}

function ensureWowGamePresencePolling() {
  if (wowGamePollTimer) return;
  let previousPollAt = Date.now();
  wowGamePollTimer = window.setInterval(() => {
    const now = Date.now();
    const resumedAfterPause = now - previousPollAt > 20000;
    previousPollAt = now;
    void refreshWowGamePresence(resumedAfterPause);
  }, 10000);
}

function connectTypingChannel() {
  if (activeRoomId === DEFAULT_CHAT_ROOM_ID) {
    typingChannel = mainPresenceChannel;
    typingPresenceSubscribed = mainPresenceSubscribed;
    if (mainPresenceSubscribed) {
      void refreshWowGamePresence(true);
      updateOnlineUsers();
    }
    return;
  }

  typingChannel = roomPresenceChannels.get(activeRoomId) || null;
  typingPresenceSubscribed = roomPresenceSubscribedIds.has(activeRoomId);
  updateOnlineUsers();
}

async function syncRoomPresenceChannels() {
  const desiredRoomIds = new Set([...joinedRoomIds].filter((roomId) => roomId !== DEFAULT_CHAT_ROOM_ID));
  const channelsToRemove = [];
  for (const [roomId, channel] of roomPresenceChannels) {
    if (desiredRoomIds.has(roomId)) continue;
    roomPresenceChannels.delete(roomId);
    roomPresenceSubscribedIds.delete(roomId);
    roomPresenceTrackedIds.delete(roomId);
    realtimeChannels = realtimeChannels.filter((item) => item !== channel);
    channelsToRemove.push(client.removeChannel(channel));
  }
  await Promise.all(channelsToRemove);

  for (const roomId of desiredRoomIds) {
    if (!roomPresenceChannels.has(roomId)) connectRoomPresenceChannel(roomId);
  }
  if (activeRoomId !== DEFAULT_CHAT_ROOM_ID) connectTypingChannel();
  updateOnlineUsers();
}

function connectRoomPresenceChannel(roomId) {
  const channel = client.channel(`chat-room-${roomId}`, {
    config: { presence: { key: String(currentUser.id) } },
  });
  roomPresenceChannels.set(roomId, channel);
  channel
    .on("broadcast", { event: "typing" }, ({ payload }) => {
      if (activeRoomId !== roomId) return;
      const username = payload?.user;
      if (!username || username === myNick) return;
      typingUsers.set(username, Date.now());
      updateTypingIndicator();
      window.setTimeout(() => {
        if (Date.now() - (typingUsers.get(username) || 0) >= 3000) {
          typingUsers.delete(username);
          updateTypingIndicator();
        }
      }, 3100);
    })
    .on("presence", { event: "sync" }, updateOnlineUsers)
    .subscribe((status) => {
      if (roomPresenceChannels.get(roomId) !== channel) return;
      if (status === "SUBSCRIBED") {
        roomPresenceSubscribedIds.add(roomId);
        if (activeRoomId === roomId) typingPresenceSubscribed = true;
        void refreshWowGamePresence(true);
        ensureWowGamePresencePolling();
        updateOnlineUsers();
        logChat("Realtime-канал комнаты подключен.");
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        roomPresenceSubscribedIds.delete(roomId);
        roomPresenceTrackedIds.delete(roomId);
        if (activeRoomId === roomId) typingPresenceSubscribed = false;
        updateOnlineUsers();
        logChat(`Ошибка Realtime-канала набора и присутствия: ${status}.`);
      }
    });

  realtimeChannels.push(channel);
}

async function pollLatestMessages() {
  if (!currentUser || messagePollInFlight) return;
  messagePollInFlight = true;
  const roomId = activeRoomId;

  try {
    let query = client
      .from("messages")
      .select("*, reactions(*), author_name:author")
      .eq("room_id", roomId)
      .order("created_at", { ascending: latestMessageTimestamp !== null })
      .limit(100);
    if (latestMessageTimestamp) query = query.gte("created_at", latestMessageTimestamp);

    const { data, error } = await query;
    if (error) throw error;
    if (roomId !== activeRoomId) {
      const incomingMessage = (data || []).find(isIncomingChatNotification);
      const incomingSystemEvent = (data || []).find(isIncomingSystemEvent);
      if (incomingSystemEvent && joinedRoomIds.has(roomId)) {
        playMessageNotificationOnce(incomingSystemEvent);
      }
      if (incomingMessage && joinedRoomIds.has(roomId)) {
        unreadRoomIds.add(roomId);
        renderRoomTabs();
        playMessageNotificationOnce(incomingMessage);
        updateUnreadIndicator(true, false);
      }
      return;
    }

    const rows = latestMessageTimestamp ? (data || []) : (data || []).slice().reverse();
    const unseen = rows
      .filter((message) => !byId(`chat-message-${message.id}`))
      .sort((left, right) => new Date(left.created_at) - new Date(right.created_at));
    const incomingMessage = unseen.find(isIncomingChatNotification);
    const incomingSystemEvent = unseen.find(isIncomingSystemEvent);
    if (incomingSystemEvent && joinedRoomIds.has(roomId)) {
      playMessageNotificationOnce(incomingSystemEvent);
    }
    const hasIncoming = Boolean(incomingMessage);
    const wasAtLatest = hasIncoming && isChatAtLatest();
    unseen.forEach((message) => upsertMessage(message));
    if (rows.length) latestMessageTimestamp = rows[rows.length - 1].created_at;

    if (unseen.length) {
      logChat(`Резервная проверка получила новые сообщения: ${unseen.length}.`);
      if (hasIncoming && joinedRoomIds.has(roomId)) {
        playMessageNotificationOnce(incomingMessage);
        if (!wasAtLatest) unreadRoomIds.add(activeRoomId);
        renderRoomTabs();
        updateUnreadIndicator(unreadRoomIds.size > 0, !wasAtLatest);
      }
    }
    if (messagePollErrorReported) {
      logChat("Резервное соединение с Supabase восстановлено.");
      messagePollErrorReported = false;
      setConnectionStatus("Чат подключен", true);
    }
  } catch (error) {
    setConnectionStatus("Восстанавливаю связь...");
    if (!messagePollErrorReported) {
      logChat(`Ошибка резервной проверки сообщений: ${error.message || error}`);
      messagePollErrorReported = true;
    }
  } finally {
    messagePollInFlight = false;
  }
}

function upsertMessage(message) {
  const pendingSubmission = findPendingSubmissionForMessage(message);
  if (pendingSubmission && reconcilePendingSubmission(pendingSubmission, message)) return false;

  const existing = byId(`chat-message-${message.id}`);
  const wasNearLatest = isNearLatestPosition();
  const node = renderMessage(message);
  if (existing) {
    messageSizeObserver?.unobserve(existing);
    existing.replaceWith(node);
  } else {
    const lastMessage = messageList.querySelector(".chat-message:last-of-type");
    const previousDateKey = lastMessage?.dataset.dateKey || null;
    appendMessageWithDate(messageList, message, node, previousDateKey);
  }
  observeMessageSize(node);
  if (!latestMessageTimestamp || new Date(message.created_at) > new Date(latestMessageTimestamp)) {
    latestMessageTimestamp = message.created_at;
  }
  if (!existing && wasNearLatest) scrollToLatest();
  else updateChatScrollButton();
  return !existing;
}

function findPendingSubmissionForMessage(message) {
  return [...pendingMessageSubmissions.values()].find((pending) =>
    pending.roomId === String(message.room_id || DEFAULT_CHAT_ROOM_ID)
    && pending.payload
    && pending.payload === message.payload) || null;
}

function releasePendingMessageMedia(pending) {
  for (const url of pending.localMediaUrls || []) URL.revokeObjectURL(url);
  pending.localMediaUrls = [];
  pending.localMedia = [];
}

function reconcilePendingSubmission(pending, message) {
  if (pending.confirmedMessage && String(pending.confirmedMessage.id) === String(message.id)) {
    pending.confirmedMessage = message;
    return false;
  }

  pending.confirmedMessage = message;
  ownReadMessageIds.delete(String(pending.optimisticId));
  messageReadReceipts.delete(String(pending.optimisticId));
  const oldNode = pending.optimisticNode;
  const existingNode = byId(`chat-message-${message.id}`);
  if (existingNode && existingNode !== oldNode) {
    const wasNearLatest = pending.roomId === activeRoomId && isNearLatestPosition();
    if (oldNode?.parentNode) {
      messageSizeObserver?.unobserve(oldNode);
      messageReadObserver?.unobserve(oldNode);
      oldNode.remove();
    }
    pending.optimisticNode = existingNode;
    observeMessageSize(existingNode);
    releasePendingMessageMedia(pending);
    if (pending.roomId === activeRoomId) {
      if (!latestMessageTimestamp || new Date(message.created_at) > new Date(latestMessageTimestamp)) {
        latestMessageTimestamp = message.created_at;
      }
      if (wasNearLatest) scrollToLatest();
      else updateChatScrollButton();
    } else {
      const cachedView = roomViewCache.get(pending.roomId);
      if (cachedView && (!cachedView.latestMessageTimestamp
        || new Date(message.created_at) > new Date(cachedView.latestMessageTimestamp))) {
        cachedView.latestMessageTimestamp = message.created_at;
      }
    }
    return true;
  }
  if (!oldNode?.parentNode) {
    releasePendingMessageMedia(pending);
    return false;
  }

  const wasNearLatest = pending.roomId === activeRoomId && isNearLatestPosition();
  const node = renderMessage(message);
  messageSizeObserver?.unobserve(oldNode);
  messageReadObserver?.unobserve(oldNode);
  oldNode.replaceWith(node);
  pending.optimisticNode = node;
  observeMessageSize(node);
  releasePendingMessageMedia(pending);

  if (pending.roomId === activeRoomId) {
    if (!latestMessageTimestamp || new Date(message.created_at) > new Date(latestMessageTimestamp)) {
      latestMessageTimestamp = message.created_at;
    }
    if (wasNearLatest) scrollToLatest();
    else updateChatScrollButton();
  } else {
    const cachedView = roomViewCache.get(pending.roomId);
    if (cachedView && (!cachedView.latestMessageTimestamp
      || new Date(message.created_at) > new Date(cachedView.latestMessageTimestamp))) {
      cachedView.latestMessageTimestamp = message.created_at;
    }
  }
  return true;
}

function decryptMessage(payload) {
  const bytes = CryptoJS.AES.decrypt(payload, masterKey);
  const decoded = bytes.toString(CryptoJS.enc.Utf8);
  if (!decoded) throw new Error("Пустой результат дешифрования");
  try {
    const parsed = JSON.parse(decoded);
    if (parsed && typeof parsed === "object") {
      return {
        text: String(parsed.text || ""),
        media: Array.isArray(parsed.media) ? parsed.media : [],
        systemEvent: ["enter", "leave"].includes(parsed.systemEvent) ? parsed.systemEvent : null,
        systemEventUserId: parsed.systemEventUserId ? String(parsed.systemEventUserId) : null,
      };
    }
  } catch {
    // Старые сообщения сайта шифровали просто текст.
  }
  return { text: decoded, media: [] };
}

function safeMediaUrl(value) {
  const url = typeof value === "string" ? value : value?.url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function readKolobokUsage() {
  try {
    const stored = JSON.parse(localStorage.getItem(kolobokUsageStorageKey) || "{}");
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored)
      .filter(([token, usage]) => kolobokByToken.has(token) && usage && Number.isFinite(usage.count))
      .map(([token, usage]) => [token, {
        count: Math.max(0, Math.floor(usage.count)),
        lastUsed: Number.isFinite(usage.lastUsed) ? usage.lastUsed : 0,
      }]));
  } catch {
    return {};
  }
}

function recordKolobokUse(token) {
  if (!kolobokByToken.has(token)) return;
  const usage = readKolobokUsage();
  const previous = usage[token] || { count: 0, lastUsed: 0 };
  usage[token] = { count: previous.count + 1, lastUsed: Date.now() };
  try {
    localStorage.setItem(kolobokUsageStorageKey, JSON.stringify(usage));
  } catch {
    // The picker remains usable when storage is unavailable.
  }
}

function getFrequentKoloboks() {
  const usage = readKolobokUsage();
  const defaultOrder = new Map(defaultFrequentKolobokTokens.map((token, index) => [token, index]));
  return kolobokSmiles
    .filter((smile) => usage[smile.token]?.count > 0 || defaultOrder.has(smile.token))
    .sort((left, right) => {
      const leftUsage = usage[left.token] || { count: 0, lastUsed: 0 };
      const rightUsage = usage[right.token] || { count: 0, lastUsed: 0 };
      return rightUsage.count - leftUsage.count
        || rightUsage.lastUsed - leftUsage.lastUsed
        || (defaultOrder.get(left.token) ?? Number.MAX_SAFE_INTEGER)
          - (defaultOrder.get(right.token) ?? Number.MAX_SAFE_INTEGER)
        || left.token.localeCompare(right.token);
    })
    .slice(0, 10);
}

function createKolobokPicker(onSelect) {
  const panel = document.createElement("div");
  panel.className = "kolobok-picker-panel";

  const controls = document.createElement("div");
  controls.className = "kolobok-picker-controls";
  const search = document.createElement("input");
  search.type = "search";
  search.className = "kolobok-picker-search";
  search.placeholder = "Поиск смайлика...";
  search.setAttribute("aria-label", "Поиск смайлика Колобка");
  const category = document.createElement("select");
  category.className = "kolobok-picker-category";
  category.setAttribute("aria-label", "Категория смайликов Колобка");
  const allCategories = document.createElement("option");
  allCategories.value = "";
  allCategories.textContent = "Все категории";
  category.append(allCategories);
  [...new Set(kolobokSmiles.map((smile) => smile.category))].forEach((categoryName) => {
    const option = document.createElement("option");
    option.value = categoryName;
    option.textContent = kolobokCategoryLabels[categoryName] || categoryName;
    category.append(option);
  });
  controls.append(search, category);

  const frequentSection = document.createElement("div");
  frequentSection.className = "kolobok-picker-frequent";
  const frequentLabel = document.createElement("span");
  frequentLabel.className = "kolobok-picker-frequent-label";
  frequentLabel.textContent = "Часто используемые";
  const frequentGrid = document.createElement("div");
  frequentGrid.className = "kolobok-picker-frequent-grid";
  frequentSection.append(frequentLabel, frequentGrid);

  const grid = document.createElement("div");
  grid.className = "kolobok-picker-grid";
  const render = () => {
    const query = search.value.trim().toLowerCase();
    const selectedCategory = category.value;
    const frequent = getFrequentKoloboks();
    const frequentTokens = new Set(frequent.map((smile) => smile.token));
    frequentSection.hidden = Boolean(query || selectedCategory);
    frequentGrid.replaceChildren(...frequent.map((smile) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "kolobok-picker-item";
      button.title = `${kolobokCategoryLabels[smile.category] || smile.category}: ${smile.title}`;
      button.setAttribute("aria-label", button.title);
      const image = document.createElement("img");
      image.src = smile.url;
      image.alt = "";
      button.append(image);
      button.addEventListener("click", () => {
        recordKolobokUse(smile.token);
        onSelect(smile.token);
      });
      return button;
    }));
    const fragment = document.createDocumentFragment();
    kolobokSmiles
      .filter((smile) => (!selectedCategory || smile.category === selectedCategory)
        && (!query || `${smile.name} ${kolobokCategoryLabels[smile.category] || smile.category}`.toLowerCase().includes(query))
        && (Boolean(query || selectedCategory) || !frequentTokens.has(smile.token)))
      .forEach((smile) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "kolobok-picker-item";
        button.title = `${kolobokCategoryLabels[smile.category] || smile.category}: ${smile.title}`;
        button.setAttribute("aria-label", button.title);
        const image = document.createElement("img");
        image.src = smile.url;
        image.alt = "";
        image.loading = "lazy";
        button.append(image);
        button.addEventListener("click", () => {
          recordKolobokUse(smile.token);
          onSelect(smile.token);
        });
        fragment.append(button);
      });
    grid.replaceChildren(fragment);
    if (!grid.childElementCount) {
      const empty = document.createElement("div");
      empty.className = "kolobok-picker-empty";
      empty.textContent = "Ничего не найдено.";
      grid.append(empty);
    }
  };
  search.addEventListener("input", render);
  category.addEventListener("change", render);
  render();

  const attribution = document.createElement("div");
  attribution.className = "kolobok-picker-attribution";
  attribution.append(document.createTextNode("Copyright © Aiwan. Kolobok Smiles · "));
  const link = document.createElement("a");
  link.href = "https://www.kolobok.us/";
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = "kolobok.us";
  attribution.append(link);
  attribution.append(document.createTextNode(" · "));
  const licenseLink = document.createElement("a");
  licenseLink.href = kolobokLicenseUrl;
  licenseLink.target = "_blank";
  licenseLink.rel = "noreferrer";
  licenseLink.textContent = "Лицензия";
  attribution.append(licenseLink);
  panel.append(controls, frequentSection, grid, attribution);
  return panel;
}

function createCombinedEmojiPicker(emojiPicker, onKolobokSelect) {
  const shell = document.createElement("div");
  shell.className = "combined-emoji-picker";
  const tabs = document.createElement("div");
  tabs.className = "combined-emoji-picker-tabs";
  tabs.setAttribute("role", "tablist");
  const emojiTab = document.createElement("button");
  emojiTab.type = "button";
  emojiTab.className = "is-active";
  emojiTab.setAttribute("role", "tab");
  emojiTab.setAttribute("aria-selected", "true");
  emojiTab.textContent = "Эмодзи";
  const kolobokTab = document.createElement("button");
  kolobokTab.type = "button";
  kolobokTab.setAttribute("role", "tab");
  kolobokTab.setAttribute("aria-selected", "false");
  kolobokTab.textContent = "Колобки";

  const emojiPanel = document.createElement("div");
  emojiPanel.className = "combined-emoji-picker-content";
  emojiPanel.setAttribute("role", "tabpanel");
  emojiPanel.append(emojiPicker);
  const kolobokPanel = createKolobokPicker(onKolobokSelect);
  kolobokPanel.classList.add("combined-emoji-picker-content");
  kolobokPanel.setAttribute("role", "tabpanel");
  kolobokPanel.hidden = true;

  const activate = (showKolobok) => {
    emojiPanel.hidden = showKolobok;
    kolobokPanel.hidden = !showKolobok;
    emojiTab.classList.toggle("is-active", !showKolobok);
    kolobokTab.classList.toggle("is-active", showKolobok);
    emojiTab.setAttribute("aria-selected", String(!showKolobok));
    kolobokTab.setAttribute("aria-selected", String(showKolobok));
  };
  emojiTab.addEventListener("click", () => activate(false));
  kolobokTab.addEventListener("click", () => activate(true));
  tabs.append(emojiTab, kolobokTab);
  shell.append(tabs, emojiPanel, kolobokPanel);
  return shell;
}

function serializeComposerNode(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || "";
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  if (node.tagName === "BR") return "\n";
  if (node.tagName === "IMG") return node.dataset.kolobokToken || node.alt || "";

  const contents = [...node.childNodes].map(serializeComposerNode).join("");
  return ["DIV", "P"].includes(node.tagName) ? `${contents}\n` : contents;
}

function getComposerText() {
  return [...messageInput.childNodes].map(serializeComposerNode).join("").replace(/\n$/, "");
}

function appendComposerText(fragment, text) {
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    if (line) fragment.append(document.createTextNode(line));
    if (index < lines.length - 1) fragment.append(document.createElement("br"));
  });
}

function setComposerText(text) {
  const fragment = document.createDocumentFragment();
  const pattern = /\[\[kolobok:[^\]]+\]\]/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > cursor) appendComposerText(fragment, text.slice(cursor, match.index));
    const smile = kolobokByToken.get(match[0]);
    if (!smile) {
      appendComposerText(fragment, match[0]);
    } else {
      const image = document.createElement("img");
      image.className = "chat-kolobok-smile";
      image.src = smile.url;
      image.alt = match[0];
      image.title = smile.title;
      image.dataset.kolobokToken = match[0];
      image.contentEditable = "false";
      image.draggable = false;
      fragment.append(image);
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) appendComposerText(fragment, text.slice(cursor));
  messageInput.replaceChildren(fragment);
  const range = document.createRange();
  range.selectNodeContents(messageInput);
  range.collapse(false);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  composerSavedRange = range.cloneRange();
  resizeComposer();
}

function rememberComposerSelection() {
  const selection = window.getSelection();
  if (selection?.rangeCount && messageInput.contains(selection.anchorNode)) {
    composerSavedRange = selection.getRangeAt(0).cloneRange();
  }
}

function composerSelectionRange() {
  const selection = window.getSelection();
  if (selection?.rangeCount && messageInput.contains(selection.anchorNode)) {
    return selection.getRangeAt(0);
  }
  if (composerSavedRange && messageInput.contains(composerSavedRange.startContainer)) {
    return composerSavedRange.cloneRange();
  }
  const range = document.createRange();
  range.selectNodeContents(messageInput);
  range.collapse(false);
  return range;
}

function insertComposerToken(token) {
  const range = composerSelectionRange();
  range.deleteContents();
  const smile = kolobokByToken.get(token);
  let insertedContent;
  let lastInsertedNode;
  if (smile) {
    insertedContent = document.createElement("img");
    insertedContent.className = "chat-kolobok-smile";
    insertedContent.src = smile.url;
    insertedContent.alt = token;
    insertedContent.title = smile.title;
    insertedContent.dataset.kolobokToken = token;
    insertedContent.contentEditable = "false";
    insertedContent.draggable = false;
    lastInsertedNode = insertedContent;
  } else {
    insertedContent = document.createDocumentFragment();
    appendComposerText(insertedContent, token);
    lastInsertedNode = insertedContent.lastChild;
  }
  if (!lastInsertedNode) return;
  range.insertNode(insertedContent);
  range.setStartAfter(lastInsertedNode);
  range.collapse(true);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  composerSavedRange = range.cloneRange();
  messageInput.focus();
  resizeComposer();
  messageInput.dispatchEvent(new Event("input", { bubbles: true }));
}

function appendLinkedText(container, text) {
  const pattern = /\[\[kolobok:[^\]]+\]\]|https?:\/\/[^\s]+/g;
  let cursor = 0;
  let firstUrl = null;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const rawUrl = match[0];
    const trailing = rawUrl.match(/[),.!?;:]+$/)?.[0] || "";
    const url = rawUrl.slice(0, rawUrl.length - trailing.length);
    if (start > cursor) container.append(document.createTextNode(text.slice(cursor, start)));
    const smile = kolobokByToken.get(url);
    if (smile) {
      const image = document.createElement("img");
      image.className = "chat-kolobok-smile";
      image.src = smile.url;
      image.alt = smile.title;
      image.title = smile.title;
      image.loading = "lazy";
      container.append(image);
      cursor = start + rawUrl.length;
      continue;
    }
    if (rawUrl.startsWith("[[kolobok:")) {
      container.append(document.createTextNode(rawUrl));
      cursor = start + rawUrl.length;
      continue;
    }
    try {
      const parsed = new URL(url);
      const link = document.createElement("a");
      link.href = parsed.href;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = url;
      container.append(link);
      if (!firstUrl) firstUrl = parsed.href;
      if (trailing) container.append(document.createTextNode(trailing));
    } catch {
      container.append(document.createTextNode(rawUrl));
    }
    cursor = start + rawUrl.length;
  }
  if (cursor < text.length) container.append(document.createTextNode(text.slice(cursor)));
  return firstUrl;
}

function renderMessage(message) {
  const node = document.createElement("article");
  node.className = "chat-message";
  node.id = `chat-message-${message.id}`;
  node.dataset.messageId = String(message.id);
  node.dataset.roomId = message.room_id || DEFAULT_CHAT_ROOM_ID;
  node.dataset.createdAt = message.created_at;
  node.dataset.dateKey = messageDateKey(message.created_at);
  node.dataset.deliveryStatus = message.delivery_status || "sent";
  const isPending = message.delivery_status === "sending";

  let authorName = message.author_name || message.author;
  if (authorName && typeof authorName === "object") authorName = authorName.username || "Участник";
  authorName = String(authorName || "Участник");
  let authorAvatar = message.author?.avatar_url
    || avatarCache.get(authorName.toLocaleLowerCase("ru-RU"));
  if (authorName.toLowerCase() === myNick.toLowerCase()) authorAvatar = currentUser?.avatar_url || authorAvatar;
  if (!authorAvatar) authorAvatar = makeAvatarUrl(authorName);
  avatarCache.set(authorName.toLocaleLowerCase("ru-RU"), authorAvatar);
  const isOwn = authorName.toLowerCase() === myNick.toLowerCase();
  node.dataset.authorName = authorName;

  let content;
  try {
    content = decryptMessage(message.payload);
  } catch {
    content = { text: "🔒 Не удалось расшифровать сообщение", media: [] };
  }
  if (content.systemEvent) {
    node.classList.add("chat-system-event");
    const text = document.createElement("span");
    text.className = "chat-system-event-text";
    text.textContent = content.text;
    const time = document.createElement("time");
    time.className = "chat-system-event-time";
    time.dateTime = message.created_at;
    time.textContent = new Date(message.created_at).toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    node.append(text, time);
    return node;
  }
  if (isOwn) {
    node.classList.add("is-own");
    ownReadMessageIds.add(String(message.id));
    if (!messageReadReceipts.has(String(message.id))) {
      messageReadReceipts.set(String(message.id), new Map());
    }
  }

  const meta = document.createElement("div");
  meta.className = "chat-message-meta";
  const avatar = document.createElement("img");
  avatar.className = "chat-message-avatar";
  avatar.src = authorAvatar;
  avatar.alt = "";
  const author = document.createElement("span");
  author.className = "chat-message-author";
  author.textContent = authorName;
  const time = document.createElement("time");
  time.className = "chat-message-time";
  time.dateTime = message.created_at;
  time.textContent = new Date(message.created_at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  meta.append(avatar, author, time);
  if (message.is_edited) {
    const edited = document.createElement("span");
    edited.className = "chat-edited-mark";
    edited.textContent = "изм.";
    meta.append(edited);
  }
  node.append(meta);

  if (message.reply_to_id) {
    const quote = document.createElement("button");
    quote.type = "button";
    quote.className = "chat-reply-quote";
    const quoteAuthor = document.createElement("span");
    quoteAuthor.className = "chat-reply-author";
    quoteAuthor.textContent = "↩ Ответ на сообщение";
    const quoteText = document.createElement("span");
    quoteText.className = "chat-reply-text";
    quoteText.textContent = "Загрузка исходного сообщения...";
    quote.append(quoteAuthor, quoteText);
    quote.addEventListener("click", () => {
      void scrollToReplyMessage(message.reply_to_id, node.dataset.roomId);
    });
    node.append(quote);
    loadReplyPreview(message.reply_to_id).then((reply) => {
      if (!quote.isConnected) return;
      if (!reply) {
        quoteText.textContent = "Исходное сообщение недоступно";
        return;
      }
      quoteAuthor.textContent = `↩ ${reply.author}`;
      quoteText.textContent = reply.text.replace(/\s+/g, " ").trim().slice(0, 120) || "Вложение";
    });
  }

  const localMedia = Array.isArray(message.local_media) ? message.local_media : null;
  const messageMedia = localMedia || content.media;
  if (messageMedia.length) {
    const media = document.createElement("div");
    media.className = "chat-message-media";
    for (const item of messageMedia) {
      const url = localMedia
        ? (typeof item.url === "string" && item.url.startsWith("blob:") ? item.url : null)
        : safeMediaUrl(item);
      if (!url) continue;
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noreferrer";
      const image = document.createElement("img");
      image.src = url;
      image.loading = "lazy";
      image.alt = localMedia ? String(item.name || "Изображение в сообщении") : "Изображение в сообщении";
      image.addEventListener("load", () => {
        if (shouldStickToLatest) scrollToLatest();
      }, { once: true });
      link.addEventListener("click", (event) => {
        event.preventDefault();
        openImageViewer(url, image.alt, link);
      });
      link.append(image);
      media.append(link);
    }
    if (media.childElementCount) node.append(media);
  }

  const body = document.createElement("div");
  body.className = "chat-message-body";
  const firstUrl = appendLinkedText(body, content.text);
  node.append(body);
  if (firstUrl) {
    const preview = document.createElement("div");
    preview.className = "chat-link-preview-slot";
    node.append(preview);
    void loadLinkPreview(firstUrl, preview);
  }

  const actions = document.createElement("div");
  actions.className = "chat-message-actions";
  if (!isPending) {
    actions.append(messageActionButton("☺", "Реакция", (event) => showReactionPicker(event, message.id)));
    actions.append(messageActionButton("↩", "Ответить", () => prepareReply(message, authorName, content.text)));
    if (isOwn) {
      actions.append(messageActionButton("✎", "Изменить", () => prepareEdit(message.id, content.text, content.media)));
      actions.append(messageActionButton("×", "Удалить", () => deleteMessage(message)));
    }
    node.append(actions);
  }

  const reactions = document.createElement("div");
  reactions.className = "chat-reactions";
  renderReactions(reactions, message.id, message.reactions || []);
  node.append(reactions);
  if (isOwn) {
    const readStatus = document.createElement("span");
    readStatus.className = "chat-message-read-status";
    readStatus.dataset.messageId = String(message.id);
    readStatus.dataset.deliveryStatus = node.dataset.deliveryStatus;
    renderMessageReadStatus(readStatus);
    node.append(readStatus);
  }
  return node;
}

function loadReplyPreview(messageId) {
  if (!replyPreviewRequests.has(messageId)) {
    const request = client
      .from("messages")
      .select("author, payload")
      .eq("id", messageId)
      .eq("room_id", activeRoomId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (error || !data) return null;
        try {
          const content = decryptMessage(data.payload);
          return { author: String(data.author || "Участник"), text: content.text };
        } catch {
          return null;
        }
      })
      .catch(() => null);
    replyPreviewRequests.set(messageId, request);
  }
  return replyPreviewRequests.get(messageId);
}

async function loadLinkPreview(url, container) {
  try {
    let request = linkPreviewRequests.get(url);
    if (!request) {
      request = (async () => {
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 7000);
        try {
          const response = await fetch(
            `https://opengraph.ninja/api/v1?url=${encodeURIComponent(url)}`,
            { signal: controller.signal },
          );
          if (!response.ok) return null;
          return await response.json();
        } finally {
          window.clearTimeout(timeout);
        }
      })();
      linkPreviewRequests.set(url, request);
    }

    const data = await request;
    if (!data || (!data.title && !data.image)) return;

    const previewLink = document.createElement("a");
    previewLink.className = "chat-link-preview";
    previewLink.href = url;
    previewLink.target = "_blank";
    previewLink.rel = "noreferrer";

    const imageUrl = safeMediaUrl(data.image?.url || data.image);
    if (imageUrl) {
      const image = document.createElement("img");
      image.src = imageUrl;
      image.alt = "";
      image.loading = "lazy";
      previewLink.append(image);
    }

    const copy = document.createElement("div");
    copy.className = "chat-link-preview-copy";
    if (data.title) {
      const title = document.createElement("div");
      title.className = "chat-link-preview-title";
      title.textContent = data.title;
      copy.append(title);
    }
    if (data.description) {
      const description = document.createElement("div");
      description.className = "chat-link-preview-description";
      description.textContent = data.description;
      copy.append(description);
    }
    const site = document.createElement("div");
    site.className = "chat-link-preview-site";
    site.textContent = new URL(url).hostname;
    copy.append(site);
    previewLink.append(copy);
    container.replaceChildren(previewLink);
  } catch {
    linkPreviewRequests.delete(url);
  }
}

function actionButton(label, title, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.setAttribute("aria-label", title);
  button.addEventListener("click", action);
  return button;
}

function messageActionButton(label, title, action) {
  const button = actionButton(label, title, action);
  button.classList.add("chat-message-action-button");
  return button;
}

function renderReactions(container, messageId, reactions) {
  container.replaceChildren();
  const grouped = new Map();
  for (const reaction of reactions) {
    if (!grouped.has(reaction.emoji)) grouped.set(reaction.emoji, []);
    grouped.get(reaction.emoji).push(reaction);
  }
  for (const [emoji, users] of grouped) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `chat-reaction${users.some((item) => item.user_id === currentUser?.id) ? " is-mine" : ""}`;
    button.title = users.map((item) => item.user_name).join(", ");
    const emojiLabel = document.createElement("span");
    emojiLabel.className = "chat-reaction-emoji";
    const smile = kolobokByToken.get(emoji);
    if (smile) {
      const image = document.createElement("img");
      image.className = "chat-kolobok-reaction";
      image.src = smile.url;
      image.alt = smile.title;
      image.title = smile.title;
      emojiLabel.append(image);
    } else {
      emojiLabel.textContent = emoji;
    }
    const count = document.createElement("span");
    count.className = "chat-reaction-count";
    count.textContent = String(users.length);
    const avatars = document.createElement("span");
    avatars.className = "chat-reaction-avatars";
    users.slice(0, 3).forEach((user) => {
      const avatarUrl = safeMediaUrl(user.user_avatar);
      if (!avatarUrl) return;
      const avatar = document.createElement("img");
      avatar.className = "chat-reaction-avatar";
      avatar.src = avatarUrl;
      avatar.alt = "";
      avatar.title = user.user_name || "Участник";
      avatars.append(avatar);
    });
    button.append(emojiLabel, count, avatars);
    button.addEventListener("click", () => toggleReaction(messageId, emoji));
    container.append(button);
  }
}

async function refreshReactions(messageId) {
  const { data, error } = await client.from("reactions").select("*").eq("message_id", messageId);
  if (error) return;
  const node = byId(`chat-message-${messageId}`);
  const container = node?.querySelector(".chat-reactions");
  if (container) renderReactions(container, messageId, data || []);
}

async function toggleReaction(messageId, emoji) {
  const { data: existing, error: lookupError } = await client
    .from("reactions")
    .select("id, emoji")
    .eq("message_id", messageId)
    .eq("user_id", currentUser.id)
    .maybeSingle();
  if (lookupError) return showChatNotice("Не удалось загрузить реакцию.");

  let result;
  if (existing?.emoji === emoji) {
    result = await client.from("reactions").delete().eq("id", existing.id);
  } else if (existing) {
    result = await client.from("reactions").update({ emoji }).eq("id", existing.id);
  } else {
    result = await client.from("reactions").insert({
      message_id: messageId,
      user_id: currentUser.id,
      user_name: currentUser.username,
      user_avatar: currentUser.avatar_url,
      emoji,
    });
  }
  if (result.error) showChatNotice("Не удалось сохранить реакцию.");
  else await refreshReactions(messageId);
}

let reactionPickerOutsideHandler = null;

function closeReactionPicker() {
  reactionPickerRequestId += 1;
  const container = byId("chat-reaction-picker-container");
  container.hidden = true;
  container.replaceChildren();
  if (reactionPickerOutsideHandler) {
    document.removeEventListener("pointerdown", reactionPickerOutsideHandler, true);
    reactionPickerOutsideHandler = null;
  }
}

async function showReactionPicker(event, messageId) {
  closeReactionPicker();
  const requestId = reactionPickerRequestId;
  const container = byId("chat-reaction-picker-container");
  container.hidden = false;
  container.textContent = "Загрузка эмодзи...";

  const pickerWidth = Math.min(352, window.innerWidth - 24);
  const pickerHeight = Math.min(435, window.innerHeight - 24);
  const left = Math.max(12, Math.min(event.clientX, window.innerWidth - pickerWidth - 12));
  let top = event.clientY + 10;
  if (top + pickerHeight > window.innerHeight - 12) top = event.clientY - pickerHeight - 10;
  container.style.left = `${left}px`;
  container.style.top = `${Math.max(12, top)}px`;

  try {
    const { Picker, data } = await loadEmojiPicker();
    if (requestId !== reactionPickerRequestId || container.hidden) return;
    const emojiPicker = new Picker({
      data,
      theme: "dark",
      locale: "ru",
      set: "native",
      onEmojiSelect: async (emoji) => {
        closeReactionPicker();
        await toggleReaction(messageId, emoji.native);
      },
    });
    container.replaceChildren(createCombinedEmojiPicker(emojiPicker, async (token) => {
      closeReactionPicker();
      await toggleReaction(messageId, token);
    }));
  } catch {
    if (requestId === reactionPickerRequestId) {
      container.textContent = "Не удалось загрузить эмодзи.";
    }
    return;
  }

  reactionPickerOutsideHandler = (pointerEvent) => {
    if (!container.contains(pointerEvent.target) && !pointerEvent.target.closest(".chat-message-actions")) {
      closeReactionPicker();
    }
  };
  window.setTimeout(() => {
    if (!container.hidden) document.addEventListener("pointerdown", reactionPickerOutsideHandler, true);
  }, 0);
}

function prepareReply(message, author, text) {
  editingId = null;
  replyToId = message.id;
  byId("chat-reply-label").textContent = `Ответ ${author}: ${text.slice(0, 100)}`;
  byId("chat-reply-preview").hidden = false;
  messageInput.focus();
}

function prepareEdit(messageId, text, media = []) {
  replyToId = null;
  editingId = messageId;
  editingMedia = media.slice();
  byId("chat-reply-label").textContent = "Редактирование сообщения";
  byId("chat-reply-preview").hidden = false;
  setComposerText(text);
  messageInput.focus();
}

function clearComposeMode() {
  replyToId = null;
  editingId = null;
  editingMedia = [];
  byId("chat-reply-preview").hidden = true;
  byId("chat-reply-label").textContent = "";
}

async function deleteMessage(message) {
  const confirmed = await confirmChatAction("Удалить это сообщение?", {
    title: "Удаление сообщения",
    confirmText: "Удалить",
  });
  if (!confirmed) return;
  try {
    const content = decryptMessage(message.payload);
    const paths = content.media.map((item) => {
      const url = safeMediaUrl(item);
      if (!url) return null;
      const marker = "/chat-media/";
      const index = url.indexOf(marker);
      return index < 0 ? null : decodeURIComponent(url.slice(index + marker.length));
    }).filter(Boolean);

    if (paths.length) {
      const { error: storageError } = await client.storage.from("chat-media").remove(paths);
      if (storageError) console.warn("Не удалось удалить вложения:", storageError);
    }
    const { error } = await client.from("messages")
      .delete()
      .eq("id", message.id)
      .eq("room_id", activeRoomId);
    if (error) throw error;
    byId(`chat-message-${message.id}`)?.remove();
  } catch (error) {
    showChatNotice(error.message || "Не удалось удалить сообщение.");
  }
}

function confirmChatAction(message, { title = "Подтверждение", confirmText = "Подтвердить" } = {}) {
  return new Promise((resolve) => {
    const modal = byId("chat-confirm-modal");
    const acceptButton = byId("chat-confirm-accept");
    const cancelButton = byId("chat-confirm-cancel");
    let settled = false;

    byId("chat-confirm-title").textContent = title;
    byId("chat-confirm-message").textContent = message;
    acceptButton.textContent = confirmText;

    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      modal.hidden = true;
      acceptButton.removeEventListener("click", onAccept);
      cancelButton.removeEventListener("click", onCancel);
      modal.removeEventListener("click", onBackdrop);
      window.removeEventListener("keydown", onKeyDown);
      resolve(accepted);
    };
    const onAccept = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (event) => {
      if (event.target === modal) finish(false);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") finish(false);
    };

    acceptButton.addEventListener("click", onAccept);
    cancelButton.addEventListener("click", onCancel);
    modal.addEventListener("click", onBackdrop);
    window.addEventListener("keydown", onKeyDown);
    modal.hidden = false;
    cancelButton.focus();
  });
}

function createPendingSubmission(text, roomId, replyId, files) {
  const localMediaUrls = [];
  const localMedia = files.map((file) => {
    const url = URL.createObjectURL(file);
    localMediaUrls.push(url);
    return { url, name: file.name };
  });
  return {
    payload: null,
    roomId,
    replyToId: replyId,
    optimisticId: `pending-${crypto.randomUUID()}`,
    optimisticCreatedAt: new Date().toISOString(),
    optimisticPayload: CryptoJS.AES.encrypt(
      JSON.stringify({ text, media: [] }),
      masterKey,
    ).toString(),
    optimisticNode: null,
    localMedia,
    localMediaUrls,
    uploadedMedia: [],
    uploadedFileCount: 0,
    insertAttempted: false,
    confirmedMessage: null,
  };
}

function appendPendingMessage(pending) {
  const message = {
    id: pending.optimisticId,
    author: myNick,
    author_name: myNick,
    payload: pending.optimisticPayload,
    room_id: pending.roomId,
    created_at: pending.optimisticCreatedAt,
    reply_to_id: pending.replyToId,
    reactions: [],
    local_media: pending.localMedia,
    delivery_status: "sending",
  };
  const node = renderMessage(message);
  pending.optimisticNode = node;
  const lastMessage = messageList.querySelector(".chat-message:last-of-type");
  appendMessageWithDate(messageList, message, node, lastMessage?.dataset.dateKey || null);
  observeMessageSize(node);
  shouldStickToLatest = true;
  scrollToLatest();
}

function setPendingDeliveryStatus(pending, deliveryStatus) {
  const node = pending.optimisticNode;
  if (!node?.parentNode || pending.confirmedMessage) return;
  node.dataset.deliveryStatus = deliveryStatus;
  const status = node.querySelector(".chat-message-read-status");
  if (!status) return;
  status.dataset.deliveryStatus = deliveryStatus;
  renderMessageReadStatus(status);
}

async function sendMessage() {
  const text = getComposerText().trim();
  const files = selectedFiles.slice();
  if ((!text && files.length === 0) || !currentUser || messageSendInFlight) return;

  const isEditing = Boolean(editingId);
  const editedMessageId = editingId;
  const roomId = activeRoomId;
  const replyId = replyToId;
  const submissionSignature = JSON.stringify({
    roomId,
    text,
    replyToId: replyId,
    files: files.map((file) => [file.name, file.size, file.lastModified, file.type]),
  });
  let pendingSubmission = isEditing ? null : pendingMessageSubmissions.get(submissionSignature);
  const sendButton = byId("chat-send-button");
  const sendStartedAt = performance.now();
  let sendSucceeded = false;
  messageSendInFlight = true;
  sendButton.disabled = true;
  logChat(isEditing ? "Сохранение изменений сообщения." : "Отправка сообщения.");

  try {
    try {
      if (!isEditing && !pendingSubmission && pendingMessageSubmissions.size >= 20) {
        throw new Error("Сначала подтвердите или повторите отправку ожидающих сообщений.");
      }
      if (!isEditing && !pendingSubmission) {
        pendingSubmission = createPendingSubmission(text, roomId, replyId, files);
        pendingMessageSubmissions.set(submissionSignature, pendingSubmission);
        appendPendingMessage(pendingSubmission);
      } else if (pendingSubmission && !pendingSubmission.confirmedMessage) {
        setPendingDeliveryStatus(pendingSubmission, "sending");
      }

      if (isEditing) {
        const media = editingMedia.slice();
        const encrypted = CryptoJS.AES.encrypt(
          JSON.stringify({ text, media }),
          masterKey,
        ).toString();
        const { error } = await client.from("messages")
          .update({ payload: encrypted, is_edited: true })
          .eq("id", editedMessageId)
          .eq("room_id", roomId);
        if (error) throw error;
      } else {
        if (!pendingSubmission.payload && !pendingSubmission.confirmedMessage) {
          for (let index = pendingSubmission.uploadedFileCount; index < files.length; index += 1) {
            const file = files[index];
            const extension = file.name.split(".").pop().replace(/[^a-z0-9]/gi, "").slice(0, 8) || "img";
            const path = `public/${Date.now()}_${crypto.randomUUID()}.${extension}`;
            const { error: uploadError } = await client.storage.from("chat-media").upload(path, file);
            if (uploadError) throw uploadError;
            const { data } = client.storage.from("chat-media").getPublicUrl(path);
            pendingSubmission.uploadedMedia.push({ url: data.publicUrl, ...(await imageSize(file)) });
            pendingSubmission.uploadedFileCount += 1;
          }
          pendingSubmission.payload = CryptoJS.AES.encrypt(
            JSON.stringify({ text, media: pendingSubmission.uploadedMedia }),
            masterKey,
          ).toString();
        }

        if (!pendingSubmission.confirmedMessage && pendingSubmission.insertAttempted) {
          const { data: existingMessage, error: lookupError } = await client.from("messages")
            .select("*, reactions(*), author_name:author")
            .eq("room_id", roomId)
            .eq("author", myNick)
            .eq("payload", pendingSubmission.payload)
            .limit(1)
            .maybeSingle();
          if (lookupError) throw lookupError;
          if (existingMessage) {
            const replaced = reconcilePendingSubmission(pendingSubmission, existingMessage);
            if (!replaced && roomId === activeRoomId && !byId(`chat-message-${existingMessage.id}`)) {
              upsertMessage(existingMessage);
            }
          }
        }

        if (!pendingSubmission.confirmedMessage) {
          pendingSubmission.insertAttempted = true;
          const { data: insertedMessage, error } = await client.from("messages")
            .insert({
              author: myNick,
              payload: pendingSubmission.payload,
              reply_to_id: pendingSubmission.replyToId,
              room_id: pendingSubmission.roomId,
            })
            .select("*, reactions(*), author_name:author")
            .single();
          if (error) throw error;
          if (insertedMessage) {
            const replaced = reconcilePendingSubmission(pendingSubmission, insertedMessage);
            if (!replaced && roomId === activeRoomId && !byId(`chat-message-${insertedMessage.id}`)) {
              upsertMessage(insertedMessage);
            }
          }
        }
        if (!pendingSubmission.confirmedMessage) throw new Error("Не получено подтверждение публикации сообщения.");
      }
      sendSucceeded = true;
    } catch (error) {
      if (!isEditing && pendingSubmission?.confirmedMessage) {
        sendSucceeded = true;
      } else {
        logChat(`Ошибка отправки сообщения через ${Math.round(performance.now() - sendStartedAt)} мс: ${error.message || error}`);
        showChatNotice(error.message || "Не удалось отправить сообщение.");
      }
    }

    if (sendSucceeded) {
      if (!isEditing) {
        pendingMessageSubmissions.delete(submissionSignature);
        releasePendingMessageMedia(pendingSubmission);
      }
      const composerUnchanged = getComposerText().trim() === text
        && replyToId === replyId
        && editingId === editedMessageId
        && selectedFiles.length === files.length
        && selectedFiles.every((file, index) => file === files[index]);
      if (composerUnchanged) {
        setComposerText("");
        selectedFiles.splice(0);
        byId("chat-file-input").value = "";
        byId("chat-attachment-previews").replaceChildren();
        clearComposeMode();
        resizeComposer();
      }
      logChat(`${isEditing ? "Сообщение изменено" : "Сообщение отправлено"} за ${Math.round(performance.now() - sendStartedAt)} мс.`);
    }
  } finally {
    messageSendInFlight = false;
    sendButton.disabled = false;
    messageInput.focus();
  }
}

function imageSize(file) {
  return new Promise((resolve) => {
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => {
      resolve({ w: image.naturalWidth || 1200, h: image.naturalHeight || 800 });
      URL.revokeObjectURL(url);
    };
    image.onerror = () => {
      resolve({ w: 1200, h: 800 });
      URL.revokeObjectURL(url);
    };
    image.src = url;
  });
}

async function handleFileSelection(event) {
  const files = Array.from(event.target.files || []);
  if (selectedFiles.length + files.length > 10) {
    showChatNotice("Можно прикрепить не более 10 изображений.");
    event.target.value = "";
    return;
  }
  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;
    try {
      const prepared = file.type === "image/gif"
        ? file
        : await imageCompression(file, { maxSizeMB: 2, maxWidthOrHeight: 1920, useWebWorker: true });
      selectedFiles.push(prepared);
    } catch (error) {
      console.warn("Не удалось подготовить изображение:", error);
    }
  }
  event.target.value = "";
  renderAttachmentPreviews();
}

function renderAttachmentPreviews() {
  const container = byId("chat-attachment-previews");
  container.replaceChildren();
  selectedFiles.forEach((file, index) => {
    const wrapper = document.createElement("div");
    wrapper.className = "chat-attachment-preview";
    const image = document.createElement("img");
    image.src = URL.createObjectURL(file);
    image.alt = file.name;
    const remove = actionButton("×", "Убрать изображение", () => {
      selectedFiles.splice(index, 1);
      renderAttachmentPreviews();
    });
    wrapper.append(image, remove);
    container.append(wrapper);
  });
}

function setupComposer() {
  resizeComposer();
  byId("chat-send-button").addEventListener("click", sendMessage);
  messageInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      sendMessage();
    }
  });
  messageInput.addEventListener("keyup", rememberComposerSelection);
  messageInput.addEventListener("mouseup", rememberComposerSelection);
  messageInput.addEventListener("paste", (event) => {
    event.preventDefault();
    const plainText = event.clipboardData?.getData("text/plain") || "";
    if (plainText) insertComposerToken(plainText);
  });
  messageInput.addEventListener("input", () => {
    rememberComposerSelection();
    resizeComposer();
    if (!typingChannel || typingSendTimer) return;
    typingChannel.send({ type: "broadcast", event: "typing", payload: { user: myNick } });
    typingSendTimer = window.setTimeout(() => { typingSendTimer = null; }, 2000);
  });
  byId("chat-attach-button").addEventListener("click", () => byId("chat-file-input").click());
  byId("chat-file-input").addEventListener("change", handleFileSelection);
  byId("chat-cancel-reply").addEventListener("click", () => {
    clearComposeMode();
    setComposerText("");
  });
  byId("chat-messages").addEventListener("scroll", () => {
    if (!replyNavigationActive && messageList.scrollHeight > messageList.clientHeight) {
      shouldStickToLatest = isNearLatestPosition();
    }
    updateChatScrollButton();
    clearUnreadIfAtLatest();
    if (!window.IntersectionObserver) scanVisibleMessagesForReads();
    if (!replyNavigationActive && messageList.scrollTop < 50) loadHistory(true);
  });
  chatScrollButton.addEventListener("click", () => {
    replyNavigationToken += 1;
    replyNavigationActive = false;
    scrollToLatest("smooth");
  });
  document.querySelectorAll("[data-view]").forEach((button) => {
    button.addEventListener("click", () => {
      if (button.dataset.view === "chat-view") {
        window.requestAnimationFrame(() => {
          clearUnreadIfAtLatest();
          scanVisibleMessagesForReads();
        });
      }
    });
  });
  const refreshVisibleChatMessages = () => {
    clearUnreadIfAtLatest();
    scanVisibleMessagesForReads();
  };
  window.addEventListener("focus", refreshVisibleChatMessages);
  document.addEventListener("visibilitychange", refreshVisibleChatMessages);

  const emojiMenu = byId("chat-emoji-menu");
  let composerPickerPromise = null;
  byId("chat-emoji-button").addEventListener("pointerdown", rememberComposerSelection);
  byId("chat-emoji-button").addEventListener("click", async () => {
    if (!emojiMenu.hidden) {
      emojiMenu.hidden = true;
      return;
    }

    emojiMenu.hidden = false;
    if (emojiMenu.childElementCount) return;

    if (!composerPickerPromise) {
      composerPickerPromise = (async () => {
        const { Picker, data } = await loadEmojiPicker();
        if (emojiMenu.hidden || emojiMenu.childElementCount) return;
        const insertChatToken = (token) => {
          insertComposerToken(token);
          emojiMenu.hidden = true;
        };
        const emojiPicker = new Picker({
          data,
          theme: "dark",
          locale: "ru",
          set: "native",
          onEmojiSelect: (emoji) => {
            insertChatToken(emoji.native);
          },
        });
        emojiMenu.replaceChildren(createCombinedEmojiPicker(emojiPicker, insertChatToken));
      })().catch(() => {
        if (!emojiMenu.hidden) emojiMenu.textContent = "Не удалось загрузить эмодзи.";
      }).finally(() => {
        composerPickerPromise = null;
      });
    }
    await composerPickerPromise;
  });
  document.addEventListener("pointerdown", (event) => {
    if (!emojiMenu.contains(event.target) && event.target !== byId("chat-emoji-button")) {
      emojiMenu.hidden = true;
    }
  });
}

function resizeComposer() {
  messageInput.style.height = "34px";
  const measuredHeight = messageInput.scrollHeight + 2;
  const nextHeight = Math.max(34, Math.min(measuredHeight, 160));
  messageInput.style.height = `${nextHeight}px`;
  messageInput.style.overflowY = measuredHeight > 120 ? "auto" : "hidden";
}

function updateTypingIndicator() {
  const now = Date.now();
  for (const [name, timestamp] of typingUsers) {
    if (now - timestamp > 3500) typingUsers.delete(name);
  }
  const names = [...typingUsers.keys()];
  const text = names.length === 1
    ? `${names[0]} печатает...`
    : names.length === 2
      ? `${names[0]} и ${names[1]} печатают...`
      : names.length > 2
        ? `${names[0]}, ${names[1]} и еще ${names.length - 2} печатают...`
        : "";
  byId("chat-typing").textContent = text;
}

function updateMuteLabel() {
  const until = Number(localStorage.getItem("chat_mute_until") || 0);
  const summary = byId("chat-sound-settings-toggle");
  const icon = summary.querySelector("i");
  const permanentlyMuted = until >= 9999999999999;
  const muted = permanentlyMuted || until > Date.now();
  let tooltip = "Настройки звука · звук включен";

  if (permanentlyMuted) {
    tooltip = "Звук отключен навсегда";
  } else if (muted) {
    const remainingSeconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    const hours = Math.floor(remainingSeconds / 3600);
    const minutes = Math.floor((remainingSeconds % 3600) / 60);
    const seconds = remainingSeconds % 60;
    const remaining = hours
      ? `${hours} ч ${minutes} мин ${seconds} сек`
      : minutes
        ? `${minutes} мин ${seconds} сек`
        : `${seconds} сек`;
    tooltip = `Звук отключен еще ${remaining}`;
  }

  summary.classList.toggle("is-muted", muted && !permanentlyMuted);
  summary.classList.toggle("is-permanently-muted", permanentlyMuted);
  summary.dataset.tooltip = tooltip;
  summary.title = tooltip;
  summary.setAttribute("aria-label", tooltip);
  icon.className = `fa-solid ${muted ? "fa-volume-xmark" : "fa-volume-high"}`;
}

function setMute(minutes) {
  const until = minutes === -1 ? 9999999999999 : minutes === 0 ? 0 : Date.now() + minutes * 60 * 1000;
  localStorage.setItem("chat_mute_until", String(until));
  updateMuteLabel();
  document.querySelector(".chat-preferences").open = false;
}

function readSoundSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SOUND_SETTINGS_KEY) || "{}");
    const normalizeVolume = (value) => Number.isFinite(Number(value))
      ? Math.max(0, Math.min(100, Number(value)))
      : 70;
    return {
      preset: [...soundPresets, "Custom"].includes(saved.preset) ? saved.preset : "Default",
      volume: normalizeVolume(saved.volume),
      enterPreset: ["Default", "ICQ", "Custom"].includes(saved.enterPreset) ? saved.enterPreset : "Default",
      enterVolume: normalizeVolume(saved.enterVolume),
      leavePreset: ["Default", "Custom"].includes(saved.leavePreset) ? saved.leavePreset : "Default",
      leaveVolume: normalizeVolume(saved.leaveVolume),
    };
  } catch {
    return {
      preset: "Default",
      volume: 70,
      enterPreset: "Default",
      enterVolume: 70,
      leavePreset: "Default",
      leaveVolume: 70,
    };
  }
}

function saveSoundSettings(settings) {
  localStorage.setItem(SOUND_SETTINGS_KEY, JSON.stringify(settings));
}

function openSoundDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SOUND_DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(SOUND_DB_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storeCustomSound(file, soundKey = "incoming_chat_message") {
  const database = await openSoundDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(SOUND_DB_STORE, "readwrite");
    transaction.objectStore(SOUND_DB_STORE).put({ blob: file, name: file.name }, soundKey);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
  database.close();
}

async function getCustomSound(soundKey = "incoming_chat_message") {
  const database = await openSoundDatabase();
  const result = await new Promise((resolve, reject) => {
    const request = database.transaction(SOUND_DB_STORE).objectStore(SOUND_DB_STORE)
      .get(soundKey);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
  database.close();
  return result;
}

async function selectedSoundSource() {
  const settings = readSoundSettings();
  const fallbackSource = soundPresetAssets["./assets/sounds/Commfort/incoming_chat_message.mp3"];
  if (settings.preset === "Custom") {
    const custom = await getCustomSound();
    return custom
      ? { source: URL.createObjectURL(custom.blob), name: custom.name, temporary: true }
      : fallbackSource ? { source: fallbackSource } : null;
  }
  const assetPath = `./assets/sounds/${settings.preset}/incoming_chat_message.mp3`;
  const source = soundPresetAssets[assetPath];
  if (!source && settings.preset === "Default") {
    return fallbackSource ? { source: fallbackSource } : null;
  }
  return source ? { source } : null;
}

async function playSelectedSound() {
  const selected = await selectedSoundSource();
  if (!selected) return;
  const settings = readSoundSettings();
  const audio = new Audio(selected.source);
  audio.volume = settings.volume / 100;
  if (selected.temporary) audio.addEventListener("ended", () => URL.revokeObjectURL(selected.source), { once: true });
  try {
    await audio.play();
  } catch {
    if (selected.temporary) URL.revokeObjectURL(selected.source);
  }
}

function playNotification() {
  const mutedUntil = Number(localStorage.getItem("chat_mute_until") || 0);
  if (Date.now() < mutedUntil) return;
  playSelectedSound().catch((error) => console.warn("Не удалось загрузить звук уведомления:", error));
}

function playMessageNotification(message) {
  let content = null;
  try {
    content = decryptMessage(message?.payload);
  } catch {
    // Messages from older clients may not contain the new event metadata.
  }
  if (content?.systemEvent) {
    if (isOwnSystemEvent(message, content)) return;
    playRoomEventSound(content.systemEvent);
    return;
  }
  if (isOwnMessage(message)) return;
  playNotification();
}

function playMessageNotificationOnce(message) {
  const messageId = message?.id;
  if (messageId == null) {
    playMessageNotification(message);
    return;
  }

  const key = String(messageId);
  if (notifiedMessageIds.has(key)) return;
  notifiedMessageIds.add(key);
  if (notifiedMessageIds.size > 200) {
    notifiedMessageIds.delete(notifiedMessageIds.values().next().value);
  }
  playMessageNotification(message);
}

function isIncomingSystemEvent(message) {
  try {
    const content = decryptMessage(message?.payload);
    return Boolean(
      content.systemEvent
      && !isOwnSystemEvent(message, content)
    );
  } catch {
    return false;
  }
}

function isIncomingChatNotification(message) {
  try {
    const content = decryptMessage(message?.payload);
    if (content.systemEvent) return false;
  } catch {
    // Fall back to the message author for legacy or unreadable messages.
  }
  return !isOwnMessage(message);
}

function isOwnSystemEvent(message, content) {
  const eventUserId = String(content?.systemEventUserId || "");
  const currentUserId = String(currentUser?.id || "");
  if (eventUserId && currentUserId) return eventUserId === currentUserId;
  return isOwnMessage(message);
}

function isOwnMessage(message) {
  const rawAuthor = message?.author_name || message?.author;
  const authorName = typeof rawAuthor === "string" ? rawAuthor : rawAuthor?.username || "";
  return Boolean(myNick && authorName.toLocaleLowerCase("ru-RU") === myNick.toLocaleLowerCase("ru-RU"));
}

function playRoomEventSound(eventType, ignoreMute = false) {
  const mutedUntil = Number(localStorage.getItem("chat_mute_until") || 0);
  if (!ignoreMute && Date.now() < mutedUntil) return;
  const soundKind = eventType === "enter" ? "enter" : "leave";
  const settings = readSoundSettings();
  const preset = settings[`${soundKind}Preset`];
  const defaultFilename = soundKind === "enter" ? "room_enter.mp3" : "room_leave.mp3";
  const defaultSource = roomEventSoundAssets[`./assets/sounds/room_events/${defaultFilename}`]
    || soundPresetAssets["./assets/sounds/Commfort/incoming_chat_message.mp3"];

  const play = async () => {
    let selected = null;
    if (preset === "Custom") {
      const custom = await getCustomSound(`user_${soundKind}`);
      selected = custom
        ? { source: URL.createObjectURL(custom.blob), temporary: true }
        : { source: defaultSource };
    } else if (soundKind === "enter" && preset === "ICQ") {
      selected = {
        source: roomEventSoundAssets["./assets/sounds/room_events/user_enter_icq.mp3"]
          || soundPresetAssets["./assets/sounds/ICQ/incoming_chat_message.mp3"]
          || defaultSource,
      };
    } else {
      selected = { source: defaultSource };
    }
    if (!selected?.source) return;

    const audio = new Audio(selected.source);
    audio.volume = settings[`${soundKind}Volume`] / 100;
    if (selected.temporary) audio.addEventListener("ended", () => URL.revokeObjectURL(selected.source), { once: true });
    try {
      await audio.play();
    } catch (error) {
      if (selected.temporary) URL.revokeObjectURL(selected.source);
      console.warn("Не удалось воспроизвести звук входа или выхода:", error);
    }
  };

  play().catch((error) => console.warn("Не удалось загрузить звук входа или выхода:", error));
}

function previewRoomEventSound(eventType) {
  playRoomEventSound(eventType, true);
}

async function publishRoomEvent(roomId, eventType, username = myNick, userId = currentUser?.id) {
  if (!currentUser || !username || !masterKey) return false;
  const entered = eventType === "enter";
  const action = entered ? "вошел" : "вышел";
  const destination = roomId === DEFAULT_CHAT_ROOM_ID
    ? entered ? "в чат" : "из чата"
    : entered ? "в комнату" : "из комнаты";
  const payload = CryptoJS.AES.encrypt(JSON.stringify({
    text: `Пользователь ${username} ${action} ${destination}`,
    media: [],
    systemEvent: eventType,
    systemEventUserId: String(userId || ""),
  }), masterKey).toString();

  try {
    const { data, error } = await client.from("messages").insert({
      author: myNick,
      payload,
      room_id: roomId,
    }).select("*, reactions(*), author_name:author").single();
    if (error) throw error;
    if (activeRoomId === roomId) upsertMessage(data);
    return true;
  } catch (error) {
    logChat(`Не удалось опубликовать событие комнаты: ${error.message || error}`);
    return false;
  }
}

async function previewSelectedSound() {
  try {
    await playSelectedSound();
  } catch (error) {
    console.warn("Не удалось прослушать звук уведомления:", error);
  }
}

async function setupSoundSettings() {
  const presetControl = byId("chat-sound-preset");
  const volumeControl = byId("chat-sound-volume");
  const volumeValue = byId("chat-sound-volume-value");
  const fileInput = byId("chat-sound-file");
  const fileLabel = document.querySelector(".chat-sound-file-label");
  const fileName = byId("chat-sound-file-name");
  const settings = readSoundSettings();
  presetControl.replaceChildren(...soundPresets.map((preset) => {
    const option = document.createElement("option");
    option.value = preset;
    option.textContent = preset === "Default" ? "По умолчанию" : preset;
    return option;
  }));
  const customOption = document.createElement("option");
  customOption.value = "Custom";
  customOption.textContent = "Свой звук";
  presetControl.append(customOption);
  presetControl.value = settings.preset;
  volumeControl.value = String(settings.volume);
  volumeValue.textContent = `${settings.volume}%`;
  const updateCustomSoundControls = () => {
    const customSelected = presetControl.value === "Custom";
    fileLabel.hidden = !customSelected;
    fileName.hidden = !customSelected;
  };
  updateCustomSoundControls();

  try {
    const custom = await getCustomSound();
    if (custom) fileName.textContent = custom.name;
  } catch (error) {
    console.warn("Не удалось загрузить пользовательский звук:", error);
  }

  presetControl.addEventListener("change", () => {
    const nextSettings = readSoundSettings();
    nextSettings.preset = presetControl.value;
    saveSoundSettings(nextSettings);
    updateCustomSoundControls();
  });
  volumeControl.addEventListener("input", () => {
    const nextSettings = readSoundSettings();
    nextSettings.volume = Number(volumeControl.value);
    volumeValue.textContent = `${nextSettings.volume}%`;
    saveSoundSettings(nextSettings);
  });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".mp3")) {
      showChatNotice("Выберите аудиофайл MP3.");
      fileInput.value = "";
      return;
    }
    try {
      await storeCustomSound(file);
      fileName.textContent = file.name;
      presetControl.value = "Custom";
      const nextSettings = readSoundSettings();
      nextSettings.preset = "Custom";
      saveSoundSettings(nextSettings);
    } catch (error) {
      console.warn("Не удалось сохранить пользовательский звук:", error);
      showChatNotice("Не удалось сохранить выбранный звуковой файл.");
    }
  });
  byId("chat-sound-preview").addEventListener("click", previewSelectedSound);

  for (const soundKind of ["enter", "leave"]) {
    const presetControl = byId(`chat-${soundKind}-sound-type`);
    const volumeControl = byId(`chat-${soundKind}-sound-volume`);
    const volumeValue = byId(`chat-${soundKind}-sound-volume-value`);
    const fileInput = byId(`chat-${soundKind}-sound-file`);
    const fileLabel = document.querySelector(`label[for="chat-${soundKind}-sound-file"]`);
    const fileName = byId(`chat-${soundKind}-sound-file-name`);
    const presetKey = `${soundKind}Preset`;
    const volumeKey = `${soundKind}Volume`;
    presetControl.value = settings[presetKey];
    volumeControl.value = String(settings[volumeKey]);
    volumeValue.textContent = `${settings[volumeKey]}%`;

    const updateCustomSoundControls = () => {
      const customSelected = presetControl.value === "Custom";
      fileLabel.hidden = !customSelected;
      fileName.hidden = !customSelected;
    };
    updateCustomSoundControls();

    try {
      const custom = await getCustomSound(`user_${soundKind}`);
      if (custom) fileName.textContent = custom.name;
    } catch (error) {
      console.warn("Не удалось загрузить пользовательский звук:", error);
    }

    presetControl.addEventListener("change", () => {
      const nextSettings = readSoundSettings();
      nextSettings[presetKey] = presetControl.value;
      saveSoundSettings(nextSettings);
      updateCustomSoundControls();
    });
    volumeControl.addEventListener("input", () => {
      const nextSettings = readSoundSettings();
      nextSettings[volumeKey] = Number(volumeControl.value);
      volumeValue.textContent = `${nextSettings[volumeKey]}%`;
      saveSoundSettings(nextSettings);
    });
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      if (!file.name.toLowerCase().endsWith(".mp3")) {
        showChatNotice("Выберите аудиофайл MP3.");
        fileInput.value = "";
        return;
      }
      try {
        await storeCustomSound(file, `user_${soundKind}`);
        fileName.textContent = file.name;
        presetControl.value = "Custom";
        const nextSettings = readSoundSettings();
        nextSettings[presetKey] = "Custom";
        saveSoundSettings(nextSettings);
        updateCustomSoundControls();
      } catch (error) {
        console.warn("Не удалось сохранить пользовательский звук:", error);
        showChatNotice("Не удалось сохранить выбранный звуковой файл.");
      }
    });
    byId(`chat-${soundKind}-sound-preview`).addEventListener("click", () => previewRoomEventSound(soundKind));
  }
}

function openAvatarDialog() {
  avatarDraft = currentUser.avatar_url || makeAvatarUrl(currentUser.username);
  byId("chat-avatar-style").value = "identicon";
  byId("chat-profile-preview").src = avatarDraft;
  byId("chat-profile-modal").hidden = false;
}

function openUserProfileDialog() {
  if (!currentUser) return;
  byId("chat-profile-user-name").textContent = currentUser.username;
  byId("chat-profile-user-avatar").src = currentUser.avatar_url || makeAvatarUrl(currentUser.username);
  byId("chat-game-status-enabled").checked = isWowStatusEnabled();
  byId("chat-admin-reset-settings").hidden = true;
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) {
    invoke("get_settings").then((settings) => {
      if (byId("chat-user-profile-modal").hidden) return;
      byId("chat-admin-reset-settings").hidden = !settings.githubToken?.trim() || settings.forceUserMode;
    }).catch((error) => console.warn("Не удалось определить режим администратора:", error));
  }
  byId("chat-profile-pages").classList.remove("is-about");
  byId("chat-user-profile-modal").hidden = false;
}

function closeUserProfileDialog() {
  byId("chat-user-profile-modal").hidden = true;
  adminResetForm.reset();
  adminResetForm.hidden = true;
  byId("chat-open-admin-reset").hidden = false;
  byId("chat-admin-reset-error").textContent = "";
  byId("chat-admin-reset-result").textContent = "";
}

function normalizeGuildCharacters(value) {
  const characters = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  const unique = new Map();
  characters.forEach((character) => {
    const trimmed = String(character || "").trim();
    if (trimmed && !unique.has(trimmed.toLocaleLowerCase("ru-RU"))) {
      unique.set(trimmed.toLocaleLowerCase("ru-RU"), trimmed);
    }
  });
  return [...unique.values()];
}

function openAboutPage() {
  byId("chat-about-error").textContent = "";
  byId("chat-about-name").value = currentUser.display_name || "";
  profileCharacterDraft = normalizeGuildCharacters(currentUser.guild_characters);
  renderCharacterTags();
  byId("chat-profile-pages").classList.add("is-about");
  window.setTimeout(() => byId("chat-about-name").focus(), 220);
}

function returnToProfileMenu() {
  byId("chat-about-error").textContent = "";
  byId("chat-profile-pages").classList.remove("is-about");
}

function renderCharacterTags() {
  const tags = byId("chat-character-tags");
  tags.replaceChildren();
  profileCharacterDraft.forEach((character, index) => {
    const tag = document.createElement("span");
    tag.className = "chat-character-tag";
    const label = document.createElement("span");
    label.textContent = character;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.setAttribute("aria-label", `Удалить персонажа ${character}`);
    remove.title = `Удалить ${character}`;
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      profileCharacterDraft.splice(index, 1);
      renderCharacterTags();
      byId("chat-about-character-input").focus();
    });
    tag.append(label, remove);
    tags.append(tag);
  });
}

function addCharacterTags(value) {
  const additions = normalizeGuildCharacters(value.split(/[\s,]+/));
  const existing = new Set(profileCharacterDraft.map((character) => character.toLocaleLowerCase("ru-RU")));
  additions.forEach((character) => {
    const key = character.toLocaleLowerCase("ru-RU");
    if (!existing.has(key)) {
      existing.add(key);
      profileCharacterDraft.push(character);
    }
  });
  renderCharacterTags();
}

async function saveAboutProfile(event) {
  event.preventDefault();
  if (!currentUser) return;

  const saveButton = byId("chat-about-save");
  const errorMessage = byId("chat-about-error");
  const displayName = byId("chat-about-name").value.trim();
  addCharacterTags(byId("chat-about-character-input").value);
  byId("chat-about-character-input").value = "";
  const guildCharacters = normalizeGuildCharacters(profileCharacterDraft);
  saveButton.disabled = true;
  errorMessage.textContent = "";

  try {
    const { data, error } = await client
      .from("profiles")
      .update({ display_name: displayName, guild_characters: guildCharacters })
      .eq("id", currentUser.id)
      .select("id, display_name, guild_characters")
      .single();
    if (error) throw error;

    currentUser = { ...currentUser, ...data };
    const ownProfile = chatUsers.find((user) => String(user.id) === String(currentUser.id));
    if (ownProfile) Object.assign(ownProfile, data);
    saveSession();
    renderChatUsers();
    returnToProfileMenu();
    showChatNotice("Информация в профиле сохранена.");
  } catch (error) {
    errorMessage.textContent = error.message || "Не удалось сохранить профиль.";
  } finally {
    saveButton.disabled = false;
  }
}

function makeAvatarUrl(username, randomize = false) {
  const style = byId("chat-avatar-style")?.value || "identicon";
  const seed = randomize ? crypto.randomUUID() : username;
  return `https://api.dicebear.com/7.x/${style}/svg?seed=${encodeURIComponent(seed)}`;
}

async function saveAvatar() {
  try {
    const { data, error } = await client.from("profiles")
      .update({ avatar_url: avatarDraft })
      .eq("id", currentUser.id)
      .select()
      .single();
    if (error) throw error;
    currentUser = data;
    saveSession();
    byId("chat-user-avatar").src = currentUser.avatar_url;
    byId("chat-profile-user-avatar").src = currentUser.avatar_url;
    byId("chat-profile-modal").hidden = true;
    showChatNotice("Аватар обновлен.");
  } catch (error) {
    showChatNotice(error.message || "Не удалось обновить аватар.");
  }
}

async function deleteAccount() {
  const confirmed = await confirmChatAction("Удалить аккаунт чата? Это действие нельзя отменить.", {
    title: "Удаление аккаунта",
    confirmText: "Удалить аккаунт",
  });
  if (!confirmed) return;
  const { error } = await client.from("profiles").delete().eq("id", currentUser.id);
  if (error) return showChatNotice(error.message || "Не удалось удалить аккаунт.");
  logout();
}

async function logout(exitApp = false) {
  if (currentUser) {
    const userId = String(currentUser.id);
    const presenceState = mainPresenceChannel?.presenceState?.() || {};
    const userHasAnotherOnlineClient = Object.entries(presenceState).some(([presenceKey, presences]) =>
      Array.isArray(presences) && presences.some((presence) =>
        String(presence?.user_id || presenceKey) === userId
        && presence?.client_id !== presenceClientId));
    if (!userHasAnotherOnlineClient) {
      try {
        const { error } = await client
          .from("profiles")
          .update({ last_online_at: new Date().toISOString() })
          .eq("id", currentUser.id);
        if (error) logChat(`Не удалось сохранить время последнего выхода из чата: ${error.message || error}`);
      } catch (error) {
        logChat(`Не удалось сохранить время последнего выхода из чата: ${error.message || error}`);
      }
    }
  }
  clearMessageReadState();
  if (
    currentUser
    && getPresencePublisherId(mainPresenceChannel?.presenceState?.() || {}) === presenceClientId
  ) {
    await publishRoomEvent(DEFAULT_CHAT_ROOM_ID, "leave");
  }
  if (wowGamePollTimer) window.clearInterval(wowGamePollTimer);
  wowGamePollTimer = null;
  if (mainPresenceReconnectTimer) window.clearTimeout(mainPresenceReconnectTimer);
  mainPresenceReconnectTimer = null;
  for (const { timer } of pendingMainPresenceEvents.values()) window.clearTimeout(timer);
  pendingMainPresenceEvents.clear();
  await Promise.all(realtimeChannels.map((channel) => client.removeChannel(channel)));
  realtimeChannels = [];
  typingChannel = null;
  mainPresenceChannel = null;
  mainPresenceSubscribed = false;
  mainPresenceInitialized = false;
  mainPresenceUsers.clear();
  recentMainPresenceEvents.clear();
  typingPresenceSubscribed = false;
  roomPresenceChannels.clear();
  roomPresenceSubscribedIds.clear();
  roomPresenceTrackedIds.clear();
  roomViewCache.clear();
  if (currentUser) {
    sessionStorage.removeItem(`${MAIN_PRESENCE_SESSION_KEY_PREFIX}${currentUser.id}`);
  }
  if (!exitApp) localStorage.removeItem(CHAT_SESSION_KEY);
  if (exitApp) {
    const invoke = window.__TAURI__?.core?.invoke;
    if (invoke) await invoke("exit_app");
    return;
  }
  window.location.reload();
}

function showChatNotice(message) {
  setAuthError(message);
  if (authGate.hidden) {
    const status = byId("chat-connection-status");
    status.textContent = message;
    status.classList.remove("is-connected");
    window.setTimeout(() => {
      if (currentUser) setConnectionStatus("Чат подключен", true);
    }, 5000);
  }
}

function setupImageViewer() {
  const viewer = byId("chat-image-viewer");
  const stage = byId("chat-image-viewer-stage");
  const image = byId("chat-image-viewer-image");

  byId("chat-image-viewer-close").addEventListener("click", closeImageViewer);
  byId("chat-image-viewer-zoom-in").addEventListener("click", () => {
    setImageViewerScale(imageViewerScale * 1.25);
  });
  byId("chat-image-viewer-zoom-out").addEventListener("click", () => {
    setImageViewerScale(imageViewerScale / 1.25);
  });
  byId("chat-image-viewer-fit").addEventListener("click", fitImageViewer);
  byId("chat-image-viewer-original").addEventListener("click", () => setImageViewerScale(1));
  viewer.addEventListener("click", (event) => {
    if (event.target === viewer || event.target === stage) closeImageViewer();
  });
  stage.addEventListener("wheel", (event) => {
    if (viewer.hidden || !imageViewerNaturalSize) return;
    event.preventDefault();
    setImageViewerScale(imageViewerScale * (event.deltaY < 0 ? 1.15 : 1 / 1.15));
  }, { passive: false });
  image.addEventListener("load", () => {
    imageViewerNaturalSize = { width: image.naturalWidth, height: image.naturalHeight };
    fitImageViewer();
  });
  window.addEventListener("resize", () => {
    if (!viewer.hidden && Math.abs(imageViewerScale - imageViewerFitScale) < 0.001) {
      fitImageViewer();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (viewer.hidden) return;
    if (event.key === "Escape") {
      closeImageViewer();
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      setImageViewerScale(imageViewerScale * 1.25);
    } else if (event.key === "-") {
      event.preventDefault();
      setImageViewerScale(imageViewerScale / 1.25);
    } else if (event.key === "0") {
      event.preventDefault();
      fitImageViewer();
    } else if (event.key === "1") {
      event.preventDefault();
      setImageViewerScale(1);
    }
  });
}

function openImageViewer(url, alt, trigger) {
  const viewer = byId("chat-image-viewer");
  const image = byId("chat-image-viewer-image");
  imageViewerReturnFocus = trigger;
  imageViewerNaturalSize = null;
  imageViewerScale = 1;
  imageViewerFitScale = 1;
  image.alt = alt;
  viewer.hidden = false;
  image.src = url;
  byId("chat-image-viewer-close").focus();
}

function setImageViewerScale(scale) {
  if (!imageViewerNaturalSize) return;
  imageViewerScale = Math.min(5, Math.max(imageViewerFitScale, scale));
  const image = byId("chat-image-viewer-image");
  image.style.width = `${Math.round(imageViewerNaturalSize.width * imageViewerScale)}px`;
  image.style.height = `${Math.round(imageViewerNaturalSize.height * imageViewerScale)}px`;
  byId("chat-image-viewer-scale").textContent = `${Math.round(imageViewerScale * 100)}%`;

  const stage = byId("chat-image-viewer-stage");
  stage.scrollLeft = Math.max(0, (stage.scrollWidth - stage.clientWidth) / 2);
  stage.scrollTop = Math.max(0, (stage.scrollHeight - stage.clientHeight) / 2);
}

function fitImageViewer() {
  if (!imageViewerNaturalSize) return;
  const stage = byId("chat-image-viewer-stage");
  const availableWidth = Math.max(100, stage.clientWidth - 48);
  const availableHeight = Math.max(100, stage.clientHeight - 48);
  imageViewerFitScale = Math.min(
    1,
    availableWidth / imageViewerNaturalSize.width,
    availableHeight / imageViewerNaturalSize.height,
  );
  setImageViewerScale(imageViewerFitScale);
}

function closeImageViewer() {
  const viewer = byId("chat-image-viewer");
  const image = byId("chat-image-viewer-image");
  viewer.hidden = true;
  image.removeAttribute("src");
  image.style.removeProperty("width");
  image.style.removeProperty("height");
  imageViewerNaturalSize = null;
  if (imageViewerReturnFocus?.isConnected) imageViewerReturnFocus.focus();
  imageViewerReturnFocus = null;
}

function setupApplicationExit() {
  const listen = window.__TAURI__?.event?.listen;
  if (!listen) return;
  void listen("app-exit-requested", async () => {
    if (appExitInProgress) return;
    appExitInProgress = true;
    await logout(true);
  });
}

function setupPreferences() {
  setupSoundSettings();
  const preferences = document.querySelector(".chat-preferences");
  document.addEventListener("click", (event) => {
    if (!preferences.contains(event.target)) preferences.open = false;
  });
  document.querySelectorAll("[data-mute]").forEach((button) => {
    button.addEventListener("click", () => setMute(Number(button.dataset.mute)));
  });
  if (!muteCountdownTimer) muteCountdownTimer = window.setInterval(updateMuteLabel, 1000);
  byId("chat-user-name").addEventListener("click", openUserProfileDialog);
  byId("chat-user-profile-close").addEventListener("click", closeUserProfileDialog);
  byId("chat-about-open").addEventListener("click", openAboutPage);
  byId("chat-game-status-enabled").addEventListener("change", (event) => {
    localStorage.setItem(WOW_STATUS_ENABLED_KEY, String(event.currentTarget.checked));
    void refreshWowGamePresence(true);
  });
  byId("chat-about-back").addEventListener("click", returnToProfileMenu);
  byId("chat-about-cancel").addEventListener("click", returnToProfileMenu);
  byId("chat-about-form").addEventListener("submit", saveAboutProfile);
  const characterInput = byId("chat-about-character-input");
  characterInput.addEventListener("input", () => {
    const value = characterInput.value;
    if (!/[\s,]/.test(value)) return;
    const parts = value.split(/[\s,]+/);
    const endedWithSeparator = /[\s,]+$/.test(value);
    const completed = endedWithSeparator ? parts : parts.slice(0, -1);
    addCharacterTags(completed.join(" "));
    characterInput.value = endedWithSeparator ? "" : parts[parts.length - 1];
  });
  characterInput.addEventListener("keydown", (event) => {
    if (["Enter", ",", " "].includes(event.key)) {
      event.preventDefault();
      addCharacterTags(characterInput.value);
      characterInput.value = "";
    } else if (event.key === "Backspace" && !characterInput.value && profileCharacterDraft.length) {
      profileCharacterDraft.pop();
      renderCharacterTags();
    }
  });
  byId("chat-character-tags-input").addEventListener("click", (event) => {
    if (!event.target.closest("button")) characterInput.focus();
  });
  byId("chat-user-profile-modal").addEventListener("click", (event) => {
    if (event.target === byId("chat-user-profile-modal")) closeUserProfileDialog();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !byId("chat-user-profile-modal").hidden) {
      closeUserProfileDialog();
    }
  });
  byId("chat-logout").addEventListener("click", () => { void logout(); });
  byId("chat-change-avatar").addEventListener("click", () => {
    closeUserProfileDialog();
    openAvatarDialog();
  });
  byId("chat-avatar-style").addEventListener("change", () => {
    avatarDraft = makeAvatarUrl(currentUser.username);
    byId("chat-profile-preview").src = avatarDraft;
  });
  byId("chat-avatar-randomize").addEventListener("click", () => {
    avatarDraft = makeAvatarUrl(currentUser.username, true);
    byId("chat-profile-preview").src = avatarDraft;
  });
  byId("chat-avatar-save").addEventListener("click", saveAvatar);
  byId("chat-avatar-cancel").addEventListener("click", () => { byId("chat-profile-modal").hidden = true; });
}

function setupChatRooms() {
  const modal = byId("chat-rooms-modal");
  byId("chat-rooms-open").addEventListener("click", openChatRooms);
  byId("chat-rooms-close").addEventListener("click", () => { modal.hidden = true; });
  modal.addEventListener("click", (event) => {
    if (event.target === modal) modal.hidden = true;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !modal.hidden) modal.hidden = true;
  });
}

function setupChatUsers() {
  const layout = byId("chat-content-layout");
  const panel = byId("chat-users-panel");
  const toggle = byId("chat-users-toggle");
  const close = byId("chat-users-close");
  const resizer = byId("chat-users-resizer");
  const savedWidth = Number(localStorage.getItem("chat_users_panel_width")) || 240;
  let panelWidth = savedWidth;
  let dragState = null;

  const clampWidth = (width) => Math.max(200, Math.min(420, layout.clientWidth - 408, width));
  const setWidth = (width) => {
    panelWidth = clampWidth(width);
    layout.style.setProperty("--chat-users-width", `${panelWidth}px`);
    resizer.setAttribute("aria-valuenow", String(Math.round(panelWidth)));
  };
  const closeDrawer = () => {
    panel.classList.remove("is-open");
    toggle.setAttribute("aria-expanded", "false");
  };
  const syncLayout = () => {
    const compact = layout.clientWidth < 608;
    const wasCompact = layout.classList.contains("is-compact");
    layout.classList.toggle("is-compact", compact);
    toggle.hidden = !compact || !currentUser;
    if (!compact && wasCompact) closeDrawer();
    if (!compact) setWidth(panelWidth);
  };

  setWidth(panelWidth);
  syncLayout();
  if (window.ResizeObserver) new ResizeObserver(syncLayout).observe(layout);
  else window.addEventListener("resize", syncLayout);

  toggle.addEventListener("click", () => {
    const opened = panel.classList.toggle("is-open");
    toggle.setAttribute("aria-expanded", String(opened));
  });
  close.addEventListener("click", closeDrawer);
  byId("chat-users-search").addEventListener("input", renderChatUsers);
  const refreshPresenceAfterResume = () => {
    if (!currentUser || document.hidden) return;
    void refreshWowGamePresence(true);
  };
  window.addEventListener("focus", refreshPresenceAfterResume);
  window.addEventListener("pageshow", refreshPresenceAfterResume);
  document.addEventListener("visibilitychange", refreshPresenceAfterResume);
  resizer.addEventListener("pointerdown", (event) => {
    if (layout.classList.contains("is-compact")) return;
    dragState = { x: event.clientX, width: panelWidth };
    resizer.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  resizer.addEventListener("pointermove", (event) => {
    if (dragState) setWidth(dragState.width + dragState.x - event.clientX);
  });
  const finishResize = () => {
    if (!dragState) return;
    dragState = null;
    localStorage.setItem("chat_users_panel_width", String(panelWidth));
  };
  resizer.addEventListener("pointerup", finishResize);
  resizer.addEventListener("pointercancel", finishResize);
  resizer.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setWidth(panelWidth + (event.key === "ArrowLeft" ? 20 : -20));
    localStorage.setItem("chat_users_panel_width", String(panelWidth));
  });
}

setupComposer();
setupPreferences();
setupImageViewer();
setupApplicationExit();
setupChatRooms();
setupChatUsers();
restoreSession();
