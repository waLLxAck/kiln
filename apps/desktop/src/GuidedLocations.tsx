import { useId, useState } from 'react';
import { ChevronDown, FolderPlus, Search } from 'lucide-react';
import type { SyncTarget } from '../../../packages/cloud/sync';
import { destinationPresets, sharedSkillReaders, type DestinationPreset } from '../../../packages/providers/skill-locations';
import { api, platform } from './api';

/** A saved choice remains bound to its ID and the folder the person saw, even if the target list refreshes. */
export type DestinationSelection = { place: string; targetId?: string; checked: boolean }[];
const display = (place: string) => place.replaceAll('\\', '/').replace(/\/+$/, '');
const key = (place: string) => platform === 'win32' ? display(place).toLowerCase() : display(place);
const presetAt = (place: string) => destinationPresets.find(p => key(p.place) === key(place));

export function initialDestinations(targets: SyncTarget[], selectedIds?: string[]): DestinationSelection {
  if (!targets.length && !selectedIds) return destinationPresets.filter(p => p.standard === 'claude' || p.standard === 'codex').map(p => ({ place: p.place, checked: true }));
  const choices = new Map<string, DestinationSelection[number]>();
  for (const target of targets) {
    const place = display(target.place), checked = !selectedIds || selectedIds.includes(target.targetId);
    if (!choices.has(key(place)) || checked) choices.set(key(place), { place, targetId: target.targetId, checked });
  }
  return [...choices.values()];
}

export function hasDestinations(value: DestinationSelection): boolean {
  return value.some(choice => choice.checked);
}

export async function prepareDestinations(value: DestinationSelection, targets: SyncTarget[]): Promise<string[]> {
  const destinations = value.filter(row => row.checked).map(({ place, targetId }) => {
    // Going back from Review can turn a new suggestion into an enrolled target while the draft stays open.
    const target = targets.find(t => targetId ? t.targetId === targetId : key(t.place) === key(place));
    if (targetId && (!target || display(target.place) !== place)) throw new Error('A selected folder changed. Refresh and choose it again.');
    return target ? { place: display(target.place), targetId: target.targetId } : { place };
  });
  return api<string[]>('targets.prepareDestinations', { destinations });
}

type Props = { targets: SyncTarget[]; value: DestinationSelection; onChange: (value: DestinationSelection) => void };
const aliases = sharedSkillReaders.map(reader => reader.name).join(', ');

export function GuidedLocations({ targets, value, onChange }: Props) {
  const [query, setQuery] = useState(''), [picking, setPicking] = useState(false), [error, setError] = useState('');
  const [expanded, setExpanded] = useState(false);
  const group = useId();
  const choices = new Map(value.map(choice => [key(choice.place), choice]));
  const configured = new Map(targets.map(target => [key(target.place), target]));
  const checked = (place: string) => Boolean(choices.get(key(place))?.checked);
  const select = (place: string, checked: boolean) => {
    const existing = configured.get(key(place));
    const next = new Map(choices);
    next.set(key(place), existing ? { place: display(existing.place), targetId: existing.targetId, checked } : { place, checked });
    onChange([...next.values()]);
  };
  const chooseFolder = async () => {
    setPicking(true); setError('');
    try {
      const path = await api<string | null>('desktop.chooseDirectory', { purpose: 'skillDestination' });
      if (!path) return;
      const { place } = await api<{ place: string }>('targets.checkDestination', { path });
      const preset = presetAt(place);
      if (preset && !preset.popular) { setQuery(''); setExpanded(true); }
      select(place, true);
    } catch (e) { setError(e instanceof Error ? e.message.replace(/^[A-Z_]+: /, '') : String(e)); }
    finally { setPicking(false); }
  };
  const other = new Map<string, DestinationPreset>();
  for (const { place } of [...targets, ...value]) {
    if (presetAt(place)) continue;
    const target = configured.get(key(place));
    other.set(key(place), { place: display(place), name: target?.name ?? 'Custom folder' });
  }
  const more = destinationPresets.filter(p => !p.popular);
  const matched = more.filter(p => [p.name, p.place, p.standard === 'agents' ? aliases : ''].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const selectedMore = more.filter(p => checked(p.place));
  const row = ({ place, name, standard }: DestinationPreset) => {
    const target = configured.get(key(place)), path = target ? display(target.place) : place;
    const description = group + '-' + encodeURIComponent(key(place));
    return <label className="guide-location" key={key(place)}>
      <input type="checkbox" checked={checked(place)} aria-label={name} aria-describedby={description} onChange={e => select(place, e.target.checked)} />
      <span>{name}{target && <small>{target.profile && target.profile !== 'Personal' ? target.profile : 'Configured'}</small>}</span>
      <code id={description}>{path}</code>
      {standard === 'agents' && <small className="guide-aliases">One copy here can serve {aliases}. Which tools load it depends on their settings.</small>}
    </label>;
  };
  return <section className="guide-locations" aria-label="Personal skill folders">
    <p>Choose the tools you use or plan to use. Kiln creates missing folders on the first install.</p>
    <fieldset disabled={picking} aria-label="Installation folders">
      <h4>Popular</h4>
      <div className="guide-location-list">{destinationPresets.filter(p => p.popular).map(row)}</div>
      {other.size > 0 && <><h4>Your other folders</h4><div className="guide-location-list">{[...other.values()].map(row)}</div></>}
      <details open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
        <summary><ChevronDown size={14} aria-hidden="true" />More tools{selectedMore.length > 0 && <span> · {selectedMore.map(p => p.name).join(', ')}</span>}</summary>
        <label className="guide-location-search"><Search size={14} aria-hidden="true" />
          <input type="search" aria-label="Search more tools" placeholder="Search by tool or folder" value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        {matched.length ? <div className="guide-location-list">{matched.map(row)}</div> : <p role="status">No matching tools. Try another name or add a custom location.</p>}
      </details>
      <button type="button" className="text-button" onClick={() => void chooseFolder()}><FolderPlus size={15} aria-hidden="true" />Add custom location…</button>
      {error && <p role="alert">{error}</p>}
    </fieldset>
    <p className="guide-location-info">Codex also reads Shared Agents. OpenCode can read both Shared Agents and Claude Code folders. Each selected folder gets its own copy.</p>
    {targets.length > 0 && <p className="guide-location-info">Unchecking a configured folder leaves it and its installed skills in place.</p>}
  </section>;
}
