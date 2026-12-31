'use client';

import type { Conversation } from '@nexus/contracts';
import { typeName } from '@/lib/format';

const KEY = 'nexus:sin-sonido';
export const soundOn = () => localStorage.getItem(KEY) === null;
export const setSound = (on: boolean) => (on ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, '1'));

function beep() {
  try {
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    volume.gain.setValueAtTime(0.08, audio.currentTime);
    volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
    tone.frequency.value = 880;
    tone.connect(volume).connect(audio.destination);
    tone.start();
    tone.stop(audio.currentTime + 0.25);
    tone.onended = () => void audio.close();
  } catch {
    /* El navegador no deja sonar nada hasta que la persona interactúa. */
  }
}

/** Avisa de lo nuevo en conversaciones no silenciadas. */
export function announce(before: Conversation[], after: Conversation[], openId: string | null): void {
  const known = new Map(before.map((c) => [c.id, c.unreadCount]));
  const news = after.filter(
    (c) => !c.isMuted && c.unreadCount > (known.get(c.id) ?? 0) && c.lastMessage?.direction === 'in' && (c.id !== openId || document.hidden),
  );
  notify(news.map((c) => ({ title: c.contact.name, body: c.lastMessage?.body ?? typeName(c.lastMessage?.type ?? ''), tag: c.id })));
}

/** Suena y, con la pestaña oculta y si la persona lo permitió, avisa en el escritorio. */
export function notify(news: Array<{ title: string; body: string; tag: string }>): void {
  if (!news.length) return;
  if (soundOn()) beep();
  if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
  for (const { title, body, tag } of news.slice(0, 3)) new Notification(title, { body, tag });
}
