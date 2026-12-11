import { OWNER_FILTER_OPTIONS, isOwnerFilter } from '../../lib/owner';
import { useApp } from '../../store/AppContext';

/** Shared Owner filter: one choice that applies to the Partition page and every Data page. */
export function OwnerFilterSelect({ labelClassName = 'font-mono uppercase text-[0.77rem] tracking-[0.05em] text-muted2 dark:text-text font-bold whitespace-nowrap' }: { labelClassName?: string }) {
  const { state, dispatch } = useApp();
  return (
    <label className="flex items-center gap-1.5 print:hidden">
      <span className={labelClassName}>Filter</span>
      <select
        aria-label="Filter by owner"
        value={state.ownerFilter}
        onChange={(event) => { if (isOwnerFilter(event.target.value)) dispatch({ type: 'settings/ownerFilter', value: event.target.value }); }}
        className={`bg-surface2 border-[1.5px] rounded-[3px] text-text font-mono text-[0.75rem] font-bold px-1.5 py-[3px] outline-none cursor-pointer focus:border-ink ${state.ownerFilter === 'all' ? 'border-border' : 'border-ink'}`}
      >
        {OWNER_FILTER_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  );
}
