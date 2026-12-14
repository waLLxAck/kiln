import { useState } from 'react';
import { AlertTriangle, Check, ChevronDown, Search } from 'lucide-react';
import type { GuideState } from '../../../packages/cloud/guided-contract';
import { initialPicks, usesSkill, type GuideItem, type Picked, type Picks } from './guided-model';

type Props = {
  items: GuideItem[]; guide: GuideState; picks: Picks; onChange: (picks: Picks) => void;
  onFresh: () => void; onInspect?: (itemId: string) => void;
};

const groups = {
  held: 'Waiting for your review', core: 'Core', selected: 'Selected machines',
  approval: 'Installed without approval', blocked: 'Needs attention', private: 'Left unchanged',
};
const selectable = (group: GuideItem['group']) => group === 'core' || group === 'selected' || group === 'held';

export function GuidedSkills({ items, guide, picks, onChange, onFresh, onInspect }: Props) {
  const [query, setQuery] = useState('');
  const shown = items.filter(({ row }) => (row.title + ' ' + row.name).toLowerCase().includes(query.trim().toLowerCase()));
  const matching = items.filter(item => item.matching).length;
  const waiting = items.filter(item => ['blocked', 'approval', 'held'].includes(item.group)).length;
  const setup = guide.setup !== 'complete';
  return <>
    <h3>{setup ? 'Which skills should sync here?' : 'Skills on this machine'}</h3>
    <p>Core follows you across trusted machines. Uncheck a shared skill to skip it here. Unchecked local skills stay private.</p>
    <div className="guide-tools">
      <span>{matching} already matching · {waiting} to review</span>
      {setup && <>
        <button className="text-button" onClick={() => onChange(initialPicks(items, guide))}>Use Core</button>
        <button className="text-button" onClick={() => onChange(initialPicks(items, guide, true))}>Choose individually</button>
        <button className="text-button" onClick={onFresh}>Start fresh</button>
      </>}
    </div>
    {items.length > 8 && <label className="fleet-search"><Search size={14} /><input type="search" aria-label="Find a skill" placeholder="Find a skill" value={query} onChange={e => setQuery(e.target.value)} /></label>}
    {!shown.length && <p className="guide-note">{items.length ? 'No matching skills.' : 'No skills yet. Choose your folders now, then add skills to Cloud when you approve them.'}</p>}
    {(Object.keys(groups) as GuideItem['group'][]).map(group => {
      const list = shown.filter(item => item.group === group);
      if (!list.length) return null;
      const count = list.filter(({ row }) => picks[row.itemId].checked).length;
      const rows = list.map(item => {
        const { row } = item;
        return <Skill key={row.itemId} guide={guide} item={item} pick={picks[row.itemId]} onInspect={onInspect}
          onChange={next => onChange({ ...picks, [row.itemId]: next })} />;
      });
      if (!selectable(group)) return <details className="guide-section" key={group}>
        <summary><ChevronDown size={15} />{groups[group]} ({list.length})</summary>
        {rows}
      </details>;
      return <section className="guide-section" key={group} aria-label={groups[group]}>
        <h4>{groups[group]}<small>{count} of {list.length} selected</small></h4>
        {rows}
      </section>;
    })}
    <p className="guide-footnote">Drafts and Local only skills stay private. Approve installed skills in Library before sharing them. Review different versions in Machines under Skills in Kiln Cloud.</p>
  </>;
}

function Skill({ item, guide, pick, onChange, onInspect }: {
  item: GuideItem; guide: GuideState; pick: Picked; onChange: (pick: Picked) => void; onInspect?: Props['onInspect'];
}) {
  const { row, group, matching, detail, remove } = item;
  const rule = guide.rules[row.itemId];
  const peers = guide.devices.filter(d => d.id !== guide.thisDeviceId);
  const assigned = peers.filter(d => rule && usesSkill(rule, d.id));
  const local = !rule && row.cloud.state === 'none';
  const change = (checked: boolean) => onChange({ checked, peers: local && !checked ? undefined : pick.peers });
  const here = <span className="guide-description">
    <strong><bdi>{row.title}</bdi></strong>
    <small className={matching ? 'guide-match' : ''}>{matching && <Check size={13} />}{detail}</small>
    {assigned.length > 0 && <small>Assigned to {assigned.map(d => d.label + (d.online ? '' : ' (offline)')).join(', ')}</small>}
  </span>;
  if (!selectable(group)) return <div className="guide-row">
    {group !== 'private' && <AlertTriangle className="guide-warning" size={15} />}{here}
    {row.local && !row.local.deleted && onInspect && <button className="text-button" onClick={() => onInspect(row.itemId)}>Open in Library</button>}
  </div>;
  return <div className="guide-row">
    <label className="guide-pick">
      <input type="checkbox" aria-label={remove ? `Remove ${row.title} here` : row.title} checked={pick.checked} onChange={e => change(e.target.checked)} />
      {here}
    </label>
    {local && group === 'core' && pick.checked && <select aria-label={`Availability of ${row.title}`} value={pick.peers ? 'selected' : 'core'}
      onChange={e => onChange({ ...pick, peers: e.target.value === 'selected' ? [] : undefined })}>
      <option value="core">Core</option><option value="selected">Selected machines</option>
    </select>}
    {pick.peers && peers.some(d => !rule?.included.includes(d.id)) && <details className="guide-peers">
      <summary><ChevronDown size={13} />Add machines{pick.peers.some(id => !rule?.included.includes(id)) && ` (${pick.peers.filter(id => !rule?.included.includes(id)).length})`}</summary>
      {peers.filter(d => !rule?.included.includes(d.id)).map(d => <label key={d.id}>
        <input type="checkbox" checked={pick.peers!.includes(d.id)} onChange={e => onChange({ ...pick,
          peers: e.target.checked ? [...pick.peers!, d.id] : pick.peers!.filter(id => id !== d.id) })} />
        <bdi>{d.label}</bdi>{!d.online && ' (offline)'}
      </label>)}
    </details>}
  </div>;
}
