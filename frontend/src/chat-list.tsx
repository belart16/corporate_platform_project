import { useEffect, useState } from 'react';
import { dayLabel, messageDate, timeLabel, type Conversation, type Message, type Request } from './chat-history';
import { Avatar, Badge, Icon } from './ui';

export type Channel = { id: number; name: string; private: boolean; kind?: 'group' | 'channel'; managed?: boolean;
  canManage?: boolean; avatar?: string | null; historyForNewMembers?: boolean; member?: false; independentTopics?: boolean;
  parentId?: number; parentName?: string; parentAvatar?: string | null; partial?: boolean; arrival?: RoomNotice };
export type RoomNotice = { id: string; channelId: number; at: string; text: string };

export function roomActivity(room: Channel, latest?: Message) {
  return Math.max(latest?.timestamp ?? 0, room.arrival ? Date.parse(room.arrival.at) / 1000 : 0);
}
export type DirectChat = { kind: 'direct'; anchor: number; conversation: Conversation; latest?: Message };
export type ChannelChat = { kind: 'channel'; id: number; topic?: string };
export type Contact = { id: string; display_name: string };
export type ChatTarget = DirectChat | ChannelChat | { kind: 'contact'; person: Contact };
export type TopicUnread = { name: string; count: number };

export function useLegacyTopicSearch(enabled: boolean, channelIds: string, generation: string, request: Request) {
  const [snapshot, setSnapshot] = useState<{ key: string; names: Map<number, string[]>; incomplete: boolean }>();
  const key = `${generation}:${channelIds}`;
  useEffect(() => {
    if (!enabled || !channelIds) return;
    let active = true;
    async function load() {
      const ids = channelIds.split(',').map(Number);
      const names = new Map<number, string[]>();
      let incomplete = false;
      for (let offset = 0; active && offset < ids.length; offset += 3) {
        const batch = ids.slice(offset, offset + 3);
        const pages = await Promise.allSettled(batch.map(id => request<string[]>(`/channels/${id}/topics`)));
        pages.forEach((page, index) => {
          if (page.status === 'fulfilled') names.set(batch[index], page.value);
          else if (page.reason?.status !== 403 && page.reason?.status !== 404) incomplete = true;
        });
      }
      if (active) setSnapshot({ key, names, incomplete });
    }
    void load();
    return () => { active = false; };
  }, [enabled, channelIds, key, request]);
  const current = enabled && snapshot?.key === key ? snapshot : undefined;
  return { names: current?.names, incomplete: current?.incomplete, loading: enabled && Boolean(channelIds) && !current };
}

export function conversationTitle(conversation: Conversation) {
  return conversation.other_participants.join(', ') || 'Избранное';
}

export function isGroup(conversation: Conversation) {
  return conversation.key.split(',').length > 2;
}

export function topicKey(topic: string) {
  return topic.toLowerCase();
}

export function chatKey(target: ChatTarget) {
  if (target.kind === 'direct') return 'direct:' + target.conversation.key;
  if (target.kind === 'channel') return `channel:${target.id}:topic:${topicKey(target.topic ?? '')}`;
  return 'contact:' + target.person.id;
}

export function pinKey(target: DirectChat | ChannelChat) {
  return target.kind === 'direct' ? chatKey(target) : 'channel:' + target.id;
}

export function topicPinKey(parentId: number, topic: string, childId?: number) {
  return childId === undefined ? `topic:${parentId}:${topicKey(topic)}` : `topic-room:${childId}`;
}

export function RoomAvatar({name, avatar}: {name: string; avatar?: string | null}) {
  if (avatar?.startsWith('data:image/jpeg;base64,')) return <img alt="" className="avatar chat-room-image" src={avatar} />;
  return <span className="chat-avatar-tint" data-tint={avatar}><Avatar name={name} /></span>;
}

export type RowMenu = (trigger: HTMLElement, point?: {x: number; y: number}) => void;

function rowMenu(menu: RowMenu) {
  return {
    onContextMenu(event: React.MouseEvent<HTMLButtonElement>) {
      event.preventDefault();
      menu(event.currentTarget, {x: event.clientX, y: event.clientY});
    },
    onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        menu(event.currentTarget);
      }
    }
  };
}

function RowAside({ latest, unread, pinned, date: explicitDate }: { latest?: Message; unread: number; pinned?: boolean; date?: Date }) {
  const date = explicitDate ?? (latest && messageDate(latest));
  return <span className="chat-row-aside">
    {date && <time dateTime={date.toISOString()} title={dayLabel.format(date)}>{timeLabel.format(date)}</time>}
    <span className="chat-row-indicators">{pinned && <span className="chat-pin-mark" title="Закреплено"><Icon name="pin" /></span>}
      {unread > 0 && <Badge tone="info">{unread}</Badge>}</span>
  </span>;
}

function unreadDescription(count: number) {
  return count > 0 ? `Непрочитанных: ${count}` : undefined;
}

function preview(message: Message) {
  return message.sender + ': ' + (message.content.trim() || (message.files.length ? 'Вложение' : 'Сообщение'));
}

export function DirectEntry({ item, active, disabled, unread, pinned, menu, choose }: { item: DirectChat;
  active: boolean; disabled: boolean; unread: number; pinned: boolean; menu: RowMenu; choose: (button: HTMLButtonElement) => void;
}) {
  const name = conversationTitle(item.conversation);
  const kind = isGroup(item.conversation) ? 'Группа' : 'Личная беседа';
  return <li className="chat-entry">
    <div className="chat-entry-row" data-current={active || undefined}>
      <button className="chat-row" type="button" aria-label={kind + ': ' + name} disabled={disabled} aria-description={unreadDescription(unread)}
        aria-current={active ? 'page' : undefined} aria-haspopup="menu" {...rowMenu(menu)} onClick={event => choose(event.currentTarget)}>
        <Avatar name={name} />
        <span className="chat-row-text">
          <strong>{name}</strong>
          {item.latest && <small>{preview(item.latest)}</small>}
        </span>
        <RowAside latest={item.latest} unread={unread} pinned={pinned} />
      </button>
    </div>
  </li>;
}

export function ChannelEntry({ channel, expanded, active, latest, unread, pinned, disabled, menu, request, fail, toggle, choose, revision,
  topicForm, available, topicPinned, topicMenu }: {
  channel: Channel; expanded: boolean; active?: ChannelChat; latest?: Message; unread: TopicUnread[]; pinned: boolean; disabled: boolean;
  choose: (topic: string | null, button: HTMLButtonElement) => void;
  menu: RowMenu; request: Request; fail: (error: unknown) => void; toggle: (button: HTMLButtonElement) => void; revision: number;
  topicForm?: React.ReactNode;
  available?: { name: string; latest?: Message; arrival?: RoomNotice }[];
  topicPinned: (topic: string) => boolean;
  topicMenu: (topic: string, trigger: HTMLElement, point?: {x: number; y: number}) => void;
}) {
  const [topics, setTopics] = useState<string[]>();
  const expandable = channel.kind !== 'group' && (channel.member !== false || channel.partial);
  const supplied = available !== undefined;
  useEffect(() => {
    if (!expanded || !expandable || supplied) return;
    let current = true;
    void request<string[]>(`/channels/${channel.id}/topics`)
      .then(items => { if (current) setTopics(items); })
      .catch(error => { if (current) fail(error); });
    return () => { current = false; };
  }, [channel.id, expanded, expandable, supplied, latest?.id, request, fail, revision]);
  const choices = available?.map(item => item.name) ?? topics;
  const ordered = choices?.slice().sort((left, right) => Number(topicPinned(right)) - Number(topicPinned(left)));
  const listId = 'channel-topics-' + channel.id;
  const totalUnread = unread.reduce((total, topic) => total + topic.count, 0);
  const description = unreadDescription(totalUnread);
  const arrival = channel.arrival && Date.parse(channel.arrival.at) / 1000 > (latest?.timestamp ?? 0) ? channel.arrival : undefined;
  return <li className="chat-entry">
    <div className="chat-entry-row" data-current={Boolean(active && !expanded) || undefined}>
      <button className="chat-row channel-toggle" type="button" aria-label={channel.name} aria-expanded={expandable ? expanded : undefined}
        aria-current={!expandable && active ? 'page' : undefined} aria-haspopup="menu" {...rowMenu(menu)}
        aria-controls={expandable ? listId : undefined} aria-busy={expanded && choices === undefined || undefined}
        aria-description={description || undefined} onClick={event => toggle(event.currentTarget)}>
        <RoomAvatar name={channel.name} avatar={channel.avatar} />
        <span className="chat-row-text">
          <strong>{channel.name}</strong>
          {arrival ? <small>{arrival.text}</small> : channel.member === false && !channel.partial ? <small>Управление</small>
            : latest && <small>{preview(latest)}</small>}
        </span>
        <RowAside latest={latest} date={arrival ? new Date(arrival.at) : undefined} unread={totalUnread} pinned={pinned} />
        {expandable && <span className="chat-chevron"><Icon name="chevron" /></span>}
      </button>
    </div>
    {expandable && <ul className="chat-topics" id={listId} hidden={!expanded || choices === undefined}>
      {ordered?.map(topic => {
        const key = topicKey(topic);
        const count = unread.find(item => topicKey(item.name) === key)?.count ?? 0;
        const dedicated = available?.find(item => item.name === topic);
        const invitationDate = dedicated?.arrival && Date.parse(dedicated.arrival.at) / 1000 > (dedicated.latest?.timestamp ?? 0)
          ? new Date(dedicated.arrival.at) : undefined;
        return <li key={topic}>
          <button className="chat-topic-row" type="button" aria-label={topic || 'Общий чат'} disabled={disabled} aria-description={unreadDescription(count)}
            aria-current={active?.topic !== undefined && topicKey(active.topic) === key ? 'page' : undefined}
            aria-haspopup="menu" {...rowMenu((trigger, point) => topicMenu(topic, trigger, point))}
            onClick={event => choose(topic, event.currentTarget)}>
            <span className="chat-row-text" title={topic}>{topic || 'Общий чат'}</span>
            <RowAside latest={dedicated?.latest ?? (latest && topicKey(latest.topic) === key ? latest : undefined)} date={invitationDate}
              unread={count} pinned={topicPinned(topic)} />
          </button>
        </li>;
      })}
      {(!channel.independentTopics || channel.canManage && channel.member !== false) && <li><button className="chat-topic-row chat-create-topic" type="button" aria-expanded={Boolean(topicForm)}
        disabled={disabled} onClick={event => choose(null, event.currentTarget)}>
        <Icon name="plus" />Новая тема
      </button>{topicForm}</li>}
    </ul>}
  </li>;
}
