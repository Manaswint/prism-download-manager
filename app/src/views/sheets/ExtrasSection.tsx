// Settings › Extras: what this build of Prism adds. Its texts are English in every language.

import { type ReactNode, useCallback, useEffect, useState } from "react";
import { NumberField, Row, Select, Switch, TextField } from "../../components/Controls";
import { Icon } from "../../design/icons";
import { type DeepPartial, patchSettings } from "../../lib/actions";
import { api } from "../../lib/api";
import { formatAgo, formatBytes } from "../../lib/format";
import { IS_MAC } from "../../lib/platform";
import type { Follow, FolderRule, PhoneInfo, Settings } from "../../lib/types";
import { attempt, toast } from "../../lib/ui";
import { copyText, pickFolder } from "../../lib/win";

const save = (patch: DeepPartial<Settings>) => void patchSettings(patch);

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="group">
    <div className="group__t">{title}</div>
    <div className="card">{children}</div>
  </div>
);

const Toggle = ({ title, hint, value, onChange }: { title: string; hint: string; value: boolean; onChange: (v: boolean) => void }) => (
  <Row title={title} hint={hint}>
    <Switch checked={value} label={title} onChange={onChange} />
  </Row>
);

export function ExtrasSection({ s }: { s: Settings }) {
  const x = s.extras;
  return (
    <>
      <p className="lead">Features added by this build of Prism.</p>
      <Follows />
      <Rules rules={x.folderRules} />
      <Group title="Downloads">
        <Toggle title="Repair damaged videos" hint="A finished video that doesn't play is fetched again by itself, only the missing parts where the site allows it" value={x.repairDamaged} onChange={(v) => save({ extras: { repairDamaged: v } })} />
        <Toggle title="Slow down while you watch" hint="Downloads ease off when a video in the browser stops to load, and speed up again afterwards" value={x.easeOff} onChange={(v) => save({ extras: { easeOff: v } })} />
        <Allowance mb={x.dataAllowanceMb} />
      </Group>
      <PhoneGroup />
    </>
  );
}

function Allowance({ mb }: { mb: number }) {
  const [used, setUsed] = useState<[number, number | null] | null>(null);
  useEffect(() => {
    if (!mb) return;
    const look = () => void api.dataUsed().then(setUsed, () => undefined);
    look();
    const timer = setInterval(look, 5000);
    return () => clearInterval(timer);
  }, [mb]);
  const left = used?.[1] ? Math.max(1, Math.ceil((used[1] - Date.now()) / 60_000)) : null;
  const hint = !mb
    ? "Most data Prism downloads in an hour, for a hotspot or a capped plan. 0 means no limit"
    : `${formatBytes(used?.[0] ?? 0)} used${left ? `, the next hour starts in ${left} min` : " so far"}. Downloads wait once it is used up`;
  return (
    <Row title="Data allowance" hint={hint}>
      <NumberField value={mb} max={10_000_000} label="Data allowance" suffix="MB/h" width={150} onCommit={(v) => save({ extras: { dataAllowanceMb: v } })} />
    </Row>
  );
}

// ---- folder rules --------------------------------------------------------------------------

function Rules({ rules }: { rules: FolderRule[] }) {
  const put = (next: FolderRule[]) => save({ extras: { folderRules: next } });
  const change = (i: number, patch: Partial<FolderRule>) => put(rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <Group title="Folder rules">
      <Row title="Save by site or name" hint="The first rule that fits picks the folder and the tag. Leave the site or the name empty to match everything; a plain folder name goes inside your download folder">
        <button type="button" className="btn" onClick={() => put([...rules, { site: "", name: "", folder: "", tag: "" }])}>
          <Icon name="plus" size={14} /> Add rule
        </button>
      </Row>
      {rules.map((r, i) => (
        <div className="xrule" key={i}>
          <TextField value={r.site} label="Site" placeholder="Site, like example.com" onCommit={(v) => change(i, { site: v.trim() })} />
          <TextField value={r.name} label="File name" placeholder="Name contains, or *.zip" onCommit={(v) => change(i, { name: v.trim() })} />
          <span className="withbtn">
            <TextField value={r.folder} label="Folder" placeholder="Folder" icon="folder" onCommit={(v) => change(i, { folder: v.trim() })} />
            <button type="button" className="btn btn--icon" aria-label="Choose the folder" data-tip="Choose the folder" onClick={() => void pickFolder(r.folder || undefined).then((p) => p && change(i, { folder: p }))}>
              <Icon name="folder-open" size={14} />
            </button>
          </span>
          <TextField value={r.tag} label="Tag" placeholder="Tag" icon="tag" onCommit={(v) => change(i, { tag: v.trim() })} />
          <button type="button" className="btn btn--icon" aria-label="Move the rule up" data-tip="Move up" disabled={i === 0} onClick={() => put([...rules.slice(0, i - 1), r, rules[i - 1], ...rules.slice(i + 1)])}>
            <Icon name="chevron-up" size={14} />
          </button>
          <button type="button" className="btn btn--icon" aria-label="Remove the rule" data-tip="Remove" onClick={() => put(rules.filter((_, j) => j !== i))}>
            <Icon name="close" size={14} />
          </button>
        </div>
      ))}
    </Group>
  );
}

// ---- followed channels ---------------------------------------------------------------------

const QUALITIES = [
  { value: "best", label: "Best quality" },
  { value: "2160", label: "Up to 2160p" },
  { value: "1080", label: "Up to 1080p" },
  { value: "720", label: "Up to 720p" },
  { value: "480", label: "Up to 480p" },
  { value: "audio", label: "Sound only" },
];

function Follows() {
  const [list, setList] = useState<Follow[]>([]);
  const [url, setUrl] = useState("");
  const [quality, setQuality] = useState("1080");
  const [folder, setFolder] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => void api.follows().then(setList, () => undefined), []);
  useEffect(() => load(), [load]);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    await work();
    setBusy(false);
    load();
  };
  const add = () =>
    run(async () => {
      const f = await attempt(api.follow(url.trim(), quality, folder), "Prism can't follow this address");
      if (!f) return;
      setUrl("");
      toast(`Following ${f.title}`, { body: "New videos download by themselves. The ones it has already don't." });
    });
  const check = () =>
    run(async () => {
      const n = await attempt(api.checkFollows(), "Couldn't look for new videos");
      if (n !== undefined && n !== null) toast(n ? `${n} new ${n === 1 ? "video" : "videos"}` : "No new videos", { ms: 2500 });
    });
  return (
    <Group title="Follow a channel or playlist">
      <Row title="New videos download by themselves" hint="Prism looks every hour while it is open. Videos that are there already are left out">
        {list.length > 0 && (
          <button type="button" className="btn" disabled={busy} onClick={() => void check()}>
            Check now
          </button>
        )}
      </Row>
      {list.map((f) => (
        <Row key={f.id} title={f.title} hint={f.error ? `Last check failed: ${f.error}` : [QUALITIES.find((q) => q.value === f.quality)?.label, `${f.added} downloaded`, `checked ${formatAgo(f.lastCheck)}`, f.folder].filter(Boolean).join(" · ")}>
          <Switch checked={!f.paused} label={`Follow ${f.title}`} onChange={(on) => void run(() => api.pauseFollow(f.id, !on))} />
          <button type="button" className="btn btn--icon" aria-label={`Stop following ${f.title}`} data-tip="Stop following" onClick={() => void run(() => api.unfollow(f.id))}>
            <Icon name="close" size={14} />
          </button>
        </Row>
      ))}
      <div className="xrule xrule--add">
        <TextField value={url} onChange={setUrl} type="url" label="Channel or playlist address" placeholder="Channel or playlist address" icon="link" onEnter={() => url.trim() && void add()} />
        <Select label="Quality" value={quality} options={QUALITIES} onChange={setQuality} width={150} />
        <button type="button" className="btn" data-tip={folder ?? "Saved like your other videos"} onClick={() => void pickFolder(folder ?? undefined).then((p) => setFolder(p || null))}>
          <Icon name="folder" size={14} /> {folder ? folder.split(/[\\/]/).pop() : "Folder"}
        </button>
        <button type="button" className="btn btn--primary" disabled={busy || !url.trim()} onClick={() => void add()}>
          {busy ? "Looking…" : "Follow"}
        </button>
      </div>
    </Group>
  );
}

// ---- phone ---------------------------------------------------------------------------------

function PhoneGroup() {
  const [info, setInfo] = useState<PhoneInfo | null>(null);
  useEffect(() => void api.phoneInfo().then(setInfo, () => undefined), []);
  const set = async (on: boolean, newCode = false) => {
    const i = await attempt(api.setPhone(on, newCode), "Couldn't switch the phone page");
    if (i) setInfo(i);
  };
  return (
    <Group title="Phone">
      <Toggle title="Control Prism from your phone" hint={`See, pause, start and add downloads from a phone on the same Wi‑Fi. Nothing is reachable from outside your home network${IS_MAC ? ". macOS may ask once whether Prism may accept connections" : ""}`} value={info?.running ?? false} onChange={(on) => void set(on)} />
      {info?.error && <Row title="The page isn't running" hint={info.error} />}
      {info?.running && (
        <Row title="Open it on the phone" hint={info.address ? `Scan the code with the camera, or open ${info.address} and enter ${info.code}` : "This computer isn't on a network"} align="start">
          <span className="xphone">
            {info.qr && <img src={`data:image/svg+xml;utf8,${encodeURIComponent(info.qr)}`} alt="Code to scan with your phone" width={132} height={132} />}
            <span className="xphone__btns">
              {info.address && (
                <button type="button" className="btn btn--sm" onClick={() => void copyText(info.address!)}>
                  <Icon name="copy" size={13} /> Copy address
                </button>
              )}
              <button type="button" className="btn btn--sm" data-tip="Phones with the old code are locked out" onClick={() => void set(true, true)}>
                New code
              </button>
            </span>
          </span>
        </Row>
      )}
    </Group>
  );
}
