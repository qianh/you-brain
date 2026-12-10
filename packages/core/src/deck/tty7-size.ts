/**
 * 一个 tty7 会话只有一个尺寸，而看它的设备宽窄不一。能自己按屏幕宽度重排内容的客户端在这里登记，
 * 会话尺寸归其中最宽的那个：它看到的是原样，其他端把同一份内容按自己的宽度重新换行。
 *
 * 例外是 tty7 自带的窗口：别人占着尺寸时它仍按自己的宽度解析输出，会话比它宽就会错乱。
 * 所以它开着这个会话时，尺寸默认留给它，登记的各端重排适配；只有某一端正在被使用时才按那一端的，
 * 离开去用 tty7 时再还回去。
 */

/** 多久查一次 tty7 窗口是否开着这个会话。 */
const DESK_CHECK_MS = 2000;

export interface SizeMember {
  /** 这一端的屏幕现在能放下多少列。 */
  cols(): number;
  /** 把会话尺寸设成这一端的。 */
  claim(): void;
  /** 把尺寸还给 tty7 自带的窗口。 */
  release(): void;
}

export interface SizeSeat {
  /** 这一端的屏幕尺寸变了。 */
  changed(): void;
  /** 这一端开始或停止被使用。 */
  focus(active: boolean): void;
  leave(): void;
}

export interface DeskWatch {
  /** tty7 自带的窗口现在是否开着这个会话。 */
  holds(): Promise<boolean>;
  intervalMs?: number | undefined;
}

interface Group {
  members: SizeMember[];
  /** 最宽的一端。 */
  owner: SizeMember | null;
  /** 正在被使用的各端，最近用的在最后。 */
  focused: SizeMember[];
  /** 现在占着尺寸的一端。 */
  holder: SizeMember | null;
  /** tty7 自带的窗口是否开着这个会话；还没查到时是 undefined，期间不动尺寸。 */
  desk: boolean | undefined;
  checking: boolean;
  timer: ReturnType<typeof setInterval> | undefined;
}

const groups = new Map<string, Group>();

/** 现在该由哪一端占尺寸：tty7 窗口没开时是最宽的一端，开着时是正在用的那端；null 表示留给 tty7。 */
function rightful(group: Group): SizeMember | null {
  return group.desk ? group.focused.at(-1) ?? null : group.owner;
}

/** 让该占的一端占上，没人该占就把占着的还回去。`renew` 是需要重设一次的那端（刚改了大小或又被用到）。 */
function settle(group: Group, renew?: SizeMember): void {
  if (group.desk === undefined) return;
  const next = rightful(group);
  if (next === null) group.holder?.release();
  else if (next !== group.holder || next === renew) next.claim();
  group.holder = next;
}

/** 选出最宽的一端；一样宽时不换人。 */
function elect(group: Group): void {
  let best = group.owner;
  for (const member of group.members) {
    if (best === null || member.cols() > best.cols()) best = member;
  }
  group.owner = best;
}

async function checkDesk(key: string, group: Group, watch: DeskWatch): Promise<void> {
  if (group.checking) return;
  group.checking = true;
  try {
    // 查不到时沿用上次的结果；一次都没查到过就当没开。
    const desk = await watch.holds().catch(() => group.desk ?? false);
    if (groups.get(key) !== group || desk === group.desk) return;
    group.desk = desk;
    settle(group);
  } finally {
    group.checking = false;
  }
}

function createGroup(key: string, watch: DeskWatch | undefined): Group {
  const group: Group = {
    members: [],
    owner: null,
    focused: [],
    holder: null,
    desk: watch ? undefined : false,
    checking: false,
    timer: undefined,
  };
  groups.set(key, group);
  if (watch) {
    group.timer = setInterval(() => void checkDesk(key, group, watch), watch.intervalMs ?? DESK_CHECK_MS);
    group.timer.unref?.();
    void checkDesk(key, group, watch);
  }
  return group;
}

export function joinSizeGroup(key: string, member: SizeMember, watch?: DeskWatch): SizeSeat {
  const group = groups.get(key) ?? createGroup(key, watch);
  group.members.push(member);
  elect(group);
  settle(group);
  const unfocus = (): void => {
    group.focused = group.focused.filter((other) => other !== member);
  };
  return {
    changed() {
      if (!group.members.includes(member)) return;
      elect(group);
      settle(group, member);
    },
    focus(active) {
      if (!group.members.includes(member)) return;
      unfocus();
      if (active) group.focused.push(member);
      settle(group, active ? member : undefined);
    },
    leave() {
      const index = group.members.indexOf(member);
      if (index < 0) return;
      group.members.splice(index, 1);
      unfocus();
      if (group.owner === member) group.owner = null;
      // 断开连接时 tty7 自己会收回它占的尺寸。
      if (group.holder === member) group.holder = null;
      elect(group);
      settle(group);
      if (group.members.length === 0) {
        clearInterval(group.timer);
        groups.delete(key);
      }
    },
  };
}

/** 不参与重排的客户端断开后，会话尺寸会停在别处，让当前最宽的一端重新设一次。 */
export function reclaimSize(key: string): void {
  const group = groups.get(key);
  if (group) settle(group, rightful(group) ?? undefined);
}
