/** Messages between content scripts / popup / options and the background (field `kind`). */
import type { ElementSource, MediaItem } from './media';
import type { BatchKind, VideoStream } from './protocol';
import type { StoredState } from './settings';

export type ConnectionState = 'unknown' | 'connected' | 'app_down' | 'host_missing' | 'error';

export interface ConnectionInfo {
  state: ConnectionState;
  appVersion?: string;
  error?: string;
  errorCode?: string;
  checkedAt?: number;
}

export interface VideoOption {
  browserAssist?: boolean;
  id: string;
  label: string;
  detail?: string;
  /** `element` = a source of the hovered <video> itself; `stream` = anything else sniffed in the tab. */
  group: 'element' | 'video' | 'audio' | 'stream';
  /** For app-resolved formats. */
  formatId?: string;
  /** For sniffed streams. */
  stream?: VideoStream;
}

/** One video on one page, for the "already sent" mark. `src`: what its element plays. */
export interface SentRef {
  page: string;
  title: string;
  src?: string;
}

/** A browser-assisted download in the popup's list. */
export interface AssistJob {
  id: string;
  title: string;
  /** `checking`: Prism has it all and looks whether it plays. */
  state: 'waiting' | 'running' | 'paused' | 'checking' | 'failed';
  received: number;
  size?: number;
  error?: string;
  /** While running: it can be paused, and outlives the browser. */
  canPause?: boolean;
  /** Waits for this time of day (HH:MM). */
  startsAt?: string;
}

/** A page picked from a list, whose video joins the browser downloads. */
export interface PickedPage {
  url: string;
  title: string;
}

/** What a page's player says about the video it plays (content script → background). */
export interface PlayingInfo {
  src: string;
  score: number;
  duration: number;
  /** Videos on the page that count: subtitles found nearby belong to it only when there is one. */
  videos: number;
  tracks: Array<{ url: string; lang: string }>;
  /** Every address the player lists, with its quality where it says one. */
  sources?: ElementSource[];
}

/** A picture of a video on the page, for the popup's list. */
export interface PreviewInfo {
  src: string;
  picture: string;
}

/** Whether the picked videos fit on the disk. */
export interface SpaceCheck {
  /** About so many bytes; from the videos whose size could be read. */
  need: number;
  free: number;
  read: number;
}

export interface VideoOptionsResult {
  /** The option one click takes, by the user's preferred quality. */
  pickId?: string;
  matchedSource?: string;
  source: 'probe' | 'sniffed';
  /** The page the app read the formats from (the hovered post on a feed); downloads use it. */
  pageUrl?: string;
  title?: string;
  options: VideoOption[];
  notice?: string;
}

export type InternalMessage =
  | { kind: 'bypass'; url?: string; ts: number }
  | { kind: 'videoOptions'; pageUrl: string; title: string; sources?: ElementSource[]; postUrl?: string; quick?: boolean; quickSrc?: string }
  | { kind: 'videoDownload'; pageUrl: string; title: string; option: VideoOption; sent?: SentRef }
  | { kind: 'videoSent'; ref: SentRef }
  | { kind: 'assistCancel'; id: string }
  | { kind: 'assistRetry'; id: string }
  | { kind: 'assistPause'; id: string }
  /** `anyway`: also if they don't fit on the disk. */
  | { kind: 'queuePages'; pages: PickedPage[]; anyway?: boolean }
  /** Which of these pages' videos are here already. */
  | { kind: 'ownedPages'; urls: string[] }
  /** A video the user watches ran out of data. */
  | { kind: 'buffering' }
  | { kind: 'pickVideos'; tabId: number }
  | { kind: 'forgetMemory' }
  | { kind: 'popupState'; tabId: number }
  | { kind: 'refreshStatus' }
  | { kind: 'downloadMedia'; tabId: number; key: string; browserAssist?: boolean }
  /** The popup's Clear: forget the media found on this tab so far (#234). */
  | { kind: 'clearMedia'; tabId: number }
  | { kind: 'collect'; tabId: number; mode: BatchKind; frameId?: number }
  | { kind: 'setPaused'; paused: boolean }
  | { kind: 'openApp'; page?: 'main' | 'browserIntegration' | 'settings' }
  | { kind: 'syncSettings' }
  | { kind: 'saveSettings'; settings: unknown };

export interface PopupState {
  assistKeys?: string[];
  /** Pictures by media key. */
  previews?: Record<string, string>;
  assistJobs?: AssistJob[];
  connection: ConnectionInfo;
  media: MediaItem[];
  state: StoredState;
  mediaTitle?: string;
  tabUrl?: string;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
  count?: number;
  /** Waits for the browser-assisted downloads before it. */
  queued?: boolean;
  /** Not started: this is what it would take. */
  space?: SpaceCheck;
}
