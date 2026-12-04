// Delivers new-follower alerts while the recipient is online using Supabase Realtime.
import { auth, supabase } from '../core/net.js';
import { bus } from '../core/events.js';
import { t } from '../core/i18n.js';
import { toast } from '../ui/dom.js';
import { playMessageAlert } from '../core/notification-sound.js';

let client;
let channel;
let recipient = '';
let queue = Promise.resolve();

async function sync() {
  const nextRecipient = auth.userId || '';
  if (nextRecipient === recipient && (channel || !nextRecipient)) return;
  recipient = nextRecipient;
  if (channel && client) {
    const previous = channel;
    channel = null;
    await client.removeChannel(previous);
  }
  if (!recipient) return;
  const currentRecipient = recipient;
  client = await supabase();
  if (recipient !== currentRecipient) return;
  channel = client.channel(`mw-follow-notifications-${currentRecipient}`)
    .on('postgres_changes', {
      event: 'INSERT',
      schema: 'public',
      table: 'mw_follow_notifications',
      filter: `recipient_id=eq.${currentRecipient}`,
    }, ({ new: notice }) => {
      if (recipient !== currentRecipient || !notice?.actor_id) return;
      const actor = String(notice.actor_name || 'MilkyWay').slice(0, 80);
      toast(`${actor} ${t('followedYou')}`);
      void playMessageAlert().catch(error => console.warn('[notifications] follow tone could not be played', error));
    })
    .subscribe(status => {
      if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) {
        console.warn(`[notifications] follow realtime ${status.toLowerCase()}`);
      }
    });
}

export function watchFollowNotifications() {
  const task = queue.catch(() => {}).then(sync);
  queue = task.catch(() => {});
  return task;
}

bus.on('auth', () => {
  watchFollowNotifications().catch(error => console.warn('[notifications] follow realtime unavailable', error));
});

window.addEventListener('online', () => {
  const previous = channel;
  channel = null;
  const reconnect = async () => {
    if (previous && client) await client.removeChannel(previous);
    await watchFollowNotifications();
  };
  void reconnect().catch(error => console.warn('[notifications] follow realtime reconnect failed', error));
});
