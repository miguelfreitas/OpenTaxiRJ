import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  connectDatabaseEmulator,
  getDatabase,
  off,
  onValue,
  push,
  ref,
  set,
  type Database,
} from 'firebase/database';
import { getApiToken, sendDriverMessage } from '../api/client';
import { RTDB_URL, USE_FIREBASE_EMULATOR } from '../config';
import type { RideDriver } from '../state/RideContext';
import { rideLog } from './rideLog';

export type ChatMessage = {
  id: string;
  text: string;
  createdAt: number;
  mine: boolean;
};

const CHAT_NAMESPACE = 'release';

let database: Database | null = null;

function db() {
  if (!database) {
    const app = getApps().length
      ? getApp()
      : initializeApp({ databaseURL: RTDB_URL });
    database = getDatabase(app);
    if (USE_FIREBASE_EMULATOR) {
      const host = RTDB_URL.includes('10.0.2.2') ? '10.0.2.2' : '127.0.0.1';
      connectDatabaseEmulator(database, host, 9000);
    }
  }
  return database;
}

function chatPath(raceId: string, box: 'Passenger' | 'Driver') {
  return `race-chat/${CHAT_NAMESPACE}/${raceId}/${box}`;
}

function normalizeMessages(
  value: unknown,
  mine: boolean,
): ChatMessage[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>)
    .map(([id, raw]) => {
      if (!raw || typeof raw !== 'object') return null;
      const item = raw as { messageText?: unknown; time?: unknown };
      if (typeof item.messageText !== 'string') return null;
      return {
        id,
        text: item.messageText,
        createdAt: Number(item.time) || 0,
        mine,
      } satisfies ChatMessage;
    })
    .filter((item): item is ChatMessage => Boolean(item));
}

// Listens only to the driver -> passenger box and reports messages that
// arrive after the listener was attached. Used to auto-open the Chat screen
// while the user is on the ride map. Messages already present when the
// listener starts are treated as a baseline and do not trigger navigation.
export function subscribeToIncomingChat(
  raceId: string,
  onMessage: (message: ChatMessage) => void,
) {
  const passengerRef = ref(db(), chatPath(raceId, 'Passenger'));
  let seen: Set<string> | null = null;
  const unsubscribe = onValue(passengerRef, (snapshot) => {
    const raw = snapshot.val();
    rideLog.event('chat.snapshot', { box: 'Passenger', raceId, raw });
    const messages = normalizeMessages(raw, false);
    const ids = new Set(messages.map((message) => message.id));
    if (seen === null) {
      seen = ids;
      return;
    }
    for (const message of messages) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      onMessage(message);
    }
  });
  return () => {
    off(passengerRef);
    unsubscribe();
  };
}

export function subscribeToChat(
  raceId: string,
  onChange: (messages: ChatMessage[]) => void,
) {
  const passengerRef = ref(db(), chatPath(raceId, 'Passenger'));
  const driverRef = ref(db(), chatPath(raceId, 'Driver'));
  let passenger: ChatMessage[] = [];
  let driver: ChatMessage[] = [];

  const emit = () => {
    const byId = new Map<string, ChatMessage>();
    for (const message of [...passenger, ...driver]) {
      byId.set(message.id, message);
    }
    onChange(
      Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt),
    );
  };

  const unsubscribePassenger = onValue(passengerRef, (snapshot) => {
    const raw = snapshot.val();
    rideLog.event('chat.snapshot', { box: 'Passenger', raceId, raw });
    passenger = normalizeMessages(raw, false);
    emit();
  });
  const unsubscribeDriver = onValue(driverRef, (snapshot) => {
    const raw = snapshot.val();
    rideLog.event('chat.snapshot', { box: 'Driver', raceId, raw });
    driver = normalizeMessages(raw, true);
    emit();
  });

  return () => {
    off(passengerRef);
    off(driverRef);
    unsubscribePassenger();
    unsubscribeDriver();
  };
}

export async function sendChatMessage(
  raceId: string,
  driver: RideDriver | null,
  text: string,
) {
  const trimmed = text.trim();
  if (!trimmed) return;
  const token = getApiToken();
  if (!token) return;

  void driver;
  const messagesRef = ref(db(), chatPath(raceId, 'Driver'));
  const messageRef = push(messagesRef);
  const messageCode = messageRef.key ?? `${Date.now()}`;
  rideLog.event('chat.send', { raceId, messageCode, text: trimmed });
  await set(messageRef, {
    messageCode,
    messageText: trimmed,
    read: false,
    time: Date.now(),
  });
  rideLog.event('chat.persisted', { raceId, messageCode });

  try {
    const response = await sendDriverMessage(raceId, trimmed);
    rideLog.event('chat.api_response', { raceId, messageCode, response });
  } catch (error) {
    rideLog.error('chat.api_error', { raceId, messageCode, error });
    return;
  }
}
