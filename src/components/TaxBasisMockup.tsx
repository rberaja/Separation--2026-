import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type ReactNode } from 'react';
import type { GroupMember } from '../lib/groups-excel';
import { sortGroupsDisplayUnits, type GroupsSortKey } from '../lib/groups-sort';
import type { OccupancyRecord } from '../lib/occupancy-excel';
import { normalizeLoanRecordTerms, parseLoansWorkbook, type LoanRecord } from '../lib/loans-excel';
import type { CapitalExpenseRecord } from '../lib/capital-expenses-excel';
import { matchMarketValueRecordsToGroups, parseMarketValueWorkbook, type MarketValueRecord, type MarketValueSource } from '../lib/market-value-excel';
import type { IncomeExpenseRecord } from '../lib/income-expenses-excel';
import { propertyKey, propertyMatches } from '../lib/property-match';
import { groupExportRecords } from '../lib/export-hierarchy';
import { basisAfterTaxYearDeduction } from '../lib/tax-basis';
import { deleteSourceReport, deleteSourceReports, loadWorkspaceSnapshot, saveSourceReport, saveWorkspaceSnapshot, type StoredSource } from '../lib/browser-data';
import { extractTaxReturnSchedules, type ExtractedMethod, type ExtractionProgress } from '../lib/tax-return-pdf';
import { useApp } from '../store/AppContext';
import { ownerVisible } from '../lib/owner';
import { OwnerFilterSelect } from './ui/OwnerFilterSelect';

type ScheduleItem = { id: string; label: string; method: ExtractedMethod; basis: number; recoveryPeriod: string; yearsLeft: number; annual: number };
type PropertySchedule = { id: string; property: string; entity: string; source: string; importedAt?: number; schedules: ScheduleItem[] };
type DealGroup = { id: string; name: string; members: GroupMember[] };
type Tab = 'groups' | 'data' | 'occupancy' | 'loans' | 'capitalExpenses' | 'marketValue' | 'incomeExpenses';
type GroupWorkbook = { name: string; individualProperties: GroupMember[] };
type MarketValueImportReport = { fileName: string; sourceKind?: MarketValueSource; omitted: MarketValueRecord[]; missingGroupProperties: string[] };
type TaxReturnImportReport = {
  sourceFiles: string[];
  importedTotals: { basis: number; depreciation: number };
  partitionTotals: { basis: number; depreciation: number };
  excludedSchedules: PropertySchedule[];
  missingGroupProperties: string[];
};
type PersistedState = { taxYear: number; groups: DealGroup[]; groupWorkbook: GroupWorkbook | null; properties: PropertySchedule[]; documents: string[]; warnings: string[]; occupancy: OccupancyRecord[]; loans: LoanRecord[]; capitalExpenses: CapitalExpenseRecord[]; marketValues: MarketValueRecord[]; incomeExpenses: IncomeExpenseRecord[]; sourceReports: StoredSource[] };

/** The Groups workbook is the authoritative property universe for valuation data. */
function marketValueGroupProperties(groups: readonly DealGroup[], groupWorkbook: GroupWorkbook | null): string[] {
  return [...groups.flatMap((group) => group.members.map((member) => member.property)), ...(groupWorkbook?.individualProperties.map((member) => member.property) ?? [])]
    .reduce<string[]>((unique, property) => unique.some((existing) => propertyMatches(existing, property)) ? unique : [...unique, property], []);
}

/** Imported Groups and tax-return data survive tab switches and reloads until the user clears them. */
const STORAGE_KEY = 'separation.taxBasis.v1';
function loadPersisted(): PersistedState | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as Partial<PersistedState>;
    if (!Array.isArray(saved.groups) || !Array.isArray(saved.properties)) return null;
    return { taxYear: Number(saved.taxYear) || new Date().getFullYear() - 1, groups: saved.groups, groupWorkbook: saved.groupWorkbook ?? null, properties: saved.properties, documents: saved.documents ?? [], warnings: saved.warnings ?? [], occupancy: saved.occupancy ?? [], loans: saved.loans ?? [], capitalExpenses: saved.capitalExpenses ?? [], marketValues: saved.marketValues ?? [], incomeExpenses: saved.incomeExpenses ?? [], sourceReports: saved.sourceReports ?? [] };
  } catch { return null; }
}
function savePersisted(state: PersistedState) { try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* storage unavailable (private window, quota) — keep working in memory */ } }

let nextLocalId = 1;
const makeId = (kind: string) => `${kind}-${nextLocalId++}`;
const reserveIds = (ids: string[]) => { for (const id of ids) { const n = Number(id.split('-').pop()); if (Number.isFinite(n) && n >= nextLocalId) nextLocalId = n + 1; } };
const money = (value: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value);
const numeric = (value: string) => Math.max(0, Number(value.replace(/[^\d.]/g, '')) || 0);
const basisLeft = (item: ScheduleItem) => basisAfterTaxYearDeduction(item.basis, item.annual);
const totals = (properties: PropertySchedule[]) => ({ basis: properties.reduce((sum, property) => sum + property.schedules.reduce((total, item) => total + basisLeft(item), 0), 0), depreciation: properties.reduce((sum, property) => sum + property.schedules.reduce((total, item) => total + item.annual, 0), 0) });
const hasMember = (group: DealGroup, property: PropertySchedule) => group.members.some((member) => propertyMatches(member.property, property.property));

/** Recreate the tax-return values that exportToPartition sends to Partition. */
function reconcileTaxReturnSchedules(properties: PropertySchedule[], groups: DealGroup[], groupWorkbook: GroupWorkbook | null, sourceFiles: string[]): TaxReturnImportReport {
  const groupProperties = marketValueGroupProperties(groups, groupWorkbook);
  if (!groupProperties.length) return { sourceFiles, importedTotals: totals(properties), partitionTotals: totals(properties), excludedSchedules: [], missingGroupProperties: [] };
  const partitionSchedules = groupProperties.flatMap((property) => {
    const schedule = latestTaxSchedule(properties, property);
    return schedule ? [schedule] : [];
  }).reduce<PropertySchedule[]>((unique, schedule) => unique.some((item) => item.id === schedule.id) ? unique : [...unique, schedule], []);
  return {
    sourceFiles,
    importedTotals: totals(properties),
    partitionTotals: totals(partitionSchedules),
    excludedSchedules: properties.filter((property) => !groupProperties.some((groupProperty) => propertyMatches(groupProperty, property.property))),
    missingGroupProperties: groupProperties.filter((property) => !properties.some((schedule) => propertyMatches(property, schedule.property))),
  };
}

/** One property can appear in multiple historical returns; only its newest schedule may feed Partition. */
const latestTaxSchedule = (properties: PropertySchedule[], propertyName: string) => properties
  .filter((property) => propertyMatches(property.property, propertyName))
  .reduce<PropertySchedule | undefined>((latest, property) =>
    !latest || (property.importedAt ?? 0) >= (latest.importedAt ?? 0) ? property : latest,
  undefined);

function groupAssignments(groups: DealGroup[], properties: PropertySchedule[]) {
  const assignments = new Map<string, string>();
  for (const group of groups) for (const property of properties) if (!assignments.has(property.id) && hasMember(group, property)) assignments.set(property.id, group.id);
  return assignments;
}
function recordGroupAssignments<T extends { property: string }>(groups: DealGroup[], records: T[]) {
  const assignments = new Map<number, string>();
  records.forEach((record, index) => {
    const match = groups.find((group) => group.members.some((member) => propertyMatches(member.property, record.property)));
    if (match) assignments.set(index, match.id);
  });
  return assignments;
}
const uniquePropertyNames = (names: string[]) => names.reduce<string[]>((unique, name) => unique.some((existing) => propertyMatches(existing, name)) ? unique : [...unique, name], []);
const marketValuePropertyExpansionId = (property: string) => `market-property:${propertyKey(property)}`;
const taxYearFromSourceNames = (names: string[]) => {
  const years = names.flatMap((name) => [...name.matchAll(/\b(20\d{2})\b/g)].map((match) => Number(match[1]))).filter((year) => year >= 2000 && year <= 2100);
  return years.length ? Math.max(...years) : undefined;
};
const reportDateFromFileName = (name: string) => {
  const match = name.match(/\b(20\d{2})[-_.](\d{1,2})[-_.](\d{1,2})\b/);
  return match ? `${match[2].padStart(2, '0')}/${match[3].padStart(2, '0')}/${match[1]}` : '';
};
const normalizeImportedPropertyName = (name: string) => name.replace(/\bDUOUGLAS\b/gi, 'DOUGLAS');
const normalizeImportedProperties = (items: PropertySchedule[]) => items.map((item) => ({ ...item, property: normalizeImportedPropertyName(item.property) }));

/** Two-stage workflow: define deal groups first, then import and inspect property-level tax schedules. */
export function TaxBasisMockup() {
  const { state, dispatch } = useApp();
  const [activeTab, setActiveTab] = useState<Tab>('groups');
  const [showMarketMockup, setShowMarketMockup] = useState(false);
  const [taxYear, setTaxYear] = useState(state.depreciationYear);
  const [properties, setProperties] = useState<PropertySchedule[]>([]);
  const [groups, setGroups] = useState<DealGroup[]>([]);
  const [groupWorkbook, setGroupWorkbook] = useState<GroupWorkbook | null>(null);
  const [documents, setDocuments] = useState<string[]>([]);
  const [notice, setNotice] = useState('Set up deal groups, then upload the partnership tax returns.');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [isImporting, setIsImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<ExtractionProgress | null>(null); const [importError, setImportError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [restored, setRestored] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [collapsedProperties, setCollapsedProperties] = useState<Set<string>>(new Set());
  const [groupsSort, setGroupsSort] = useState<{ key: GroupsSortKey; asc: boolean }>({ key: 'name', asc: true });
  const [groupsCollapsed, setGroupsCollapsed] = useState(false);
  const [groupsOutputOpen, setGroupsOutputOpen] = useState(false);
  const [dataOutputOpen, setDataOutputOpen] = useState(false);
  const [dataSortAsc, setDataSortAsc] = useState(true);
  const [occupancy, setOccupancy] = useState<OccupancyRecord[]>([]);
  const [loans, setLoans] = useState<LoanRecord[]>([]);
  const [capitalExpenses, setCapitalExpenses] = useState<CapitalExpenseRecord[]>([]);
  const [marketValues, setMarketValues] = useState<MarketValueRecord[]>([]);
  const [marketValueImportReport, setMarketValueImportReport] = useState<MarketValueImportReport | null>(null);
  const [taxReturnImportReport, setTaxReturnImportReport] = useState<TaxReturnImportReport | null>(null);
  const [incomeExpenses, setIncomeExpenses] = useState<IncomeExpenseRecord[]>([]);
  const [sourceReports, setSourceReports] = useState<StoredSource[]>([]);
  const [occupancyExpanded, setOccupancyExpanded] = useState<Set<string>>(new Set());
  const [occupancyCollapsed, setOccupancyCollapsed] = useState<Set<string>>(new Set());
  const [loansExpanded, setLoansExpanded] = useState<Set<string>>(new Set());
  const [loansCollapsed, setLoansCollapsed] = useState<Set<string>>(new Set());
  const [occupancyOutputOpen, setOccupancyOutputOpen] = useState(false);
  const [loansOutputOpen, setLoansOutputOpen] = useState(false);
  const [occupancySort, setOccupancySort] = useState<{ key: 'name' | 'occupancy'; asc: boolean }>({ key: 'name', asc: true });
  const [loansSortAsc, setLoansSortAsc] = useState(true);
  const [capitalExpensesExpanded, setCapitalExpensesExpanded] = useState<Set<string>>(new Set());
  const [capitalExpensesCollapsed, setCapitalExpensesCollapsed] = useState<Set<string>>(new Set());
  const [marketValueExpanded, setMarketValueExpanded] = useState<Set<string>>(new Set());
  const [capitalExpensesOutputOpen, setCapitalExpensesOutputOpen] = useState(false);
  const [marketValueOutputOpen, setMarketValueOutputOpen] = useState(false);
  const [marketUploadChoiceOpen, setMarketUploadChoiceOpen] = useState(false);
  const [marketTemplateChoiceOpen, setMarketTemplateChoiceOpen] = useState(false);
  const [capitalExpensesSortAsc, setCapitalExpensesSortAsc] = useState(true);
  const [marketValueSort, setMarketValueSort] = useState<{ key: 'name' | 'marketValue'; asc: boolean }>({ key: 'name', asc: true });
  const [incomeExpensesExpanded, setIncomeExpensesExpanded] = useState<Set<string>>(new Set());
  const [incomeExpensesCollapsed, setIncomeExpensesCollapsed] = useState<Set<string>>(new Set());
  const [incomeExpensesOutputOpen, setIncomeExpensesOutputOpen] = useState(false);
  const [incomeExpensesSort, setIncomeExpensesSort] = useState<{ key: 'name' | 'income' | 'expenses' | 'noi'; asc: boolean }>({ key: 'income', asc: false });
  const returnFileRef = useRef<HTMLInputElement>(null);
  const groupsFileRef = useRef<HTMLInputElement>(null);
  const occupancyFileRef = useRef<HTMLInputElement>(null);
  const loansFileRef = useRef<HTMLInputElement>(null);
  const capitalExpensesFileRef = useRef<HTMLInputElement>(null);
  const marketValueFileRef = useRef<HTMLInputElement>(null);
  const marketValueSourceRef = useRef<MarketValueSource>('bov');
  const incomeExpensesFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setShowMarketMockup(new URLSearchParams(window.location.search).has('market-mock'));
  }, []);
  useEffect(() => {
    const saved = loadPersisted();
    if (saved) {
      reserveIds([...saved.groups.map((group) => group.id), ...saved.properties.flatMap((property) => [property.id, ...property.schedules.map((item) => item.id)])]);
      setTaxYear(taxYearFromSourceNames(saved.sourceReports.filter((report) => report.kind === 'tax-returns').map((report) => report.name)) ?? saved.taxYear); setGroups(saved.groups); setGroupWorkbook(saved.groupWorkbook); setProperties(normalizeImportedProperties(saved.properties)); setDocuments(saved.documents); setWarnings(saved.warnings); setOccupancy(saved.occupancy); setLoans(saved.loans); setCapitalExpenses(saved.capitalExpenses); setMarketValues(saved.marketValues); setIncomeExpenses(saved.incomeExpenses); setSourceReports(saved.sourceReports);
      const restoredParts = [saved.groups.length ? `${saved.groups.length} groups${saved.groupWorkbook ? ` from ${saved.groupWorkbook.name}` : ''}` : '', saved.properties.length ? `${saved.properties.length} property ${saved.properties.length === 1 ? 'schedule' : 'schedules'}` : ''].filter(Boolean);
      if (restoredParts.length) setNotice(`Restored ${restoredParts.join(' and ')}. Use Clear All to start over.`);
    }
    setRestored(true);
  }, []);
  useEffect(() => {
    if (!restored) return;
    const snapshot = { taxYear, groups, groupWorkbook, properties, documents, warnings, occupancy, loans, capitalExpenses, marketValues, incomeExpenses, sourceReports };
    savePersisted(snapshot);
    void saveWorkspaceSnapshot(snapshot).catch(() => { /* localStorage fallback is still available */ });
  }, [restored, taxYear, groups, groupWorkbook, properties, documents, warnings, occupancy, loans, capitalExpenses, marketValues, incomeExpenses, sourceReports]);

  useEffect(() => {
    void loadWorkspaceSnapshot<PersistedState>().then((saved) => {
      if (!saved || !Array.isArray(saved.groups) || !Array.isArray(saved.properties)) return;
      const reports = saved.sourceReports ?? [];
      setTaxYear(taxYearFromSourceNames(reports.filter((report) => report.kind === 'tax-returns').map((report) => report.name)) ?? saved.taxYear); setGroups(saved.groups); setGroupWorkbook(saved.groupWorkbook); setProperties(normalizeImportedProperties(saved.properties)); setDocuments(saved.documents ?? []); setWarnings(saved.warnings ?? []); setOccupancy(saved.occupancy ?? []); setLoans(saved.loans ?? []); setCapitalExpenses(saved.capitalExpenses ?? []); setMarketValues(saved.marketValues ?? []); setIncomeExpenses(saved.incomeExpenses ?? []); setSourceReports(reports);
    }).catch(() => { /* IndexedDB may be disabled; localStorage was already tried */ });
  }, []);

  // A report created during an import is intentionally session-only. On a
  // restore or hot reload, remove legacy valuation rows outside the Groups
  // workbook before they can be displayed or sent to Partition.
  useEffect(() => {
    if (!groupWorkbook) return;
    const groupProperties = marketValueGroupProperties(groups, groupWorkbook);
    if (!groupProperties.length) return;
    setMarketValues((current) => {
      const reconciled = matchMarketValueRecordsToGroups(current, groupProperties).imported;
      return reconciled.length === current.length ? current : reconciled;
    });
    if (marketValueImportReport || !marketValues.length) return;
    const missingGroupProperties = groupProperties.filter((property) => !marketValues.some((record) => propertyMatches(property, record.property)));
    setMarketValueImportReport({ fileName: 'Currently loaded Market Value data', omitted: [], missingGroupProperties });
  }, [groupWorkbook, groups, marketValueImportReport, marketValues]);

  // Compare the latest imported tax-return schedules with the exact schedule
  // totals exportToPartition will send to the Partition workspace.
  useEffect(() => {
    if (!properties.length) { setTaxReturnImportReport(null); return; }
    const report = reconcileTaxReturnSchedules(properties, groups, groupWorkbook, documents);
    const totalsDiffer = report.importedTotals.basis !== report.partitionTotals.basis || report.importedTotals.depreciation !== report.partitionTotals.depreciation;
    setTaxReturnImportReport(totalsDiffer || report.excludedSchedules.length ? report : null);
  }, [properties, groups, groupWorkbook, documents]);

  const sourceId = (kind: string, file: File) => `${kind}-${file.name}-${file.lastModified}-${file.size}`;
  const preserveSource = (kind: string, file: File) => {
    const source: StoredSource = { id: sourceId(kind, file), kind, name: file.name, type: file.type || 'application/octet-stream', importedAt: new Date().toISOString() };
    setSourceReports((current) => [...current.filter((item) => item.id !== source.id), source]);
    void saveSourceReport(source, file).catch(() => setNotice('The extracted values were kept, but this browser could not retain the original report file.'));
  };

  const updateProperty = (id: string, patch: Partial<Omit<PropertySchedule, 'id' | 'schedules'>>) => setProperties((current) => current.map((property) => property.id === id ? { ...property, ...patch } : property));
  const updateComponent = (propertyId: string, componentId: string, patch: Partial<ScheduleItem>) => setProperties((current) => current.map((property) => property.id === propertyId ? { ...property, schedules: property.schedules.map((component) => component.id === componentId ? { ...component, ...patch } : component) } : property));
  const updateGroup = (id: string, patch: Partial<DealGroup>) => setGroups((current) => current.map((group) => group.id === id ? { ...group, ...patch } : group));

  const importGroupsFile = async (file: File) => {
    try {
      const { parseGroupsWorkbook } = await import('../lib/groups-excel');
      const imported = parseGroupsWorkbook(await file.arrayBuffer());
      setGroups(imported.groups.map((group) => ({ id: makeId('group'), ...group })));
      setGroupWorkbook({ name: file.name, individualProperties: imported.individualProperties });
      setNotice(`Loaded ${imported.groups.length} groups from ${file.name}. ${imported.individualProperties.length} properties will remain individual selection units.`);
      setActiveTab('groups');
      preserveSource('groups', file);
    } catch (error) { setNotice(`Could not read the Groups workbook: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const handleGroupsFile = (event: ChangeEvent<HTMLInputElement>) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importGroupsFile(file); };

  const importOccupancyFile = async (file: File) => {
    try {
      const { parseOccupancyWorkbook } = await import('../lib/occupancy-excel');
      const imported = parseOccupancyWorkbook(isPdf(file) ? await (await import('../lib/property-report-pdf')).reportPdfToWorkbook(file) : await file.arrayBuffer());
      setOccupancy(imported);
      setNotice(`Loaded occupancy for ${imported.length} ${imported.length === 1 ? 'property' : 'properties'} from ${file.name}.`);
      setActiveTab('occupancy');
      preserveSource('occupancy', file);
    } catch (error) { setNotice(`Could not read the rent roll: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const handleOccupancyFile = (event: ChangeEvent<HTMLInputElement>) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importOccupancyFile(file); };

  const importLoansFile = async (file: File) => {
    try {
      const imported = parseLoansWorkbook(isPdf(file) ? await (await import('../lib/property-report-pdf')).reportPdfToWorkbook(file) : await file.arrayBuffer());
      setLoans(imported);
      setNotice(`Loaded ${imported.length} ${imported.length === 1 ? 'loan' : 'loans'} from ${file.name}.`);
      setActiveTab('loans');
      preserveSource('loans', file);
    } catch (error) { setNotice(`Could not read the loan schedule: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const handleLoansFile = (event: ChangeEvent<HTMLInputElement>) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importLoansFile(file); };

  const importCapitalExpensesFile = async (file: File) => {
    try {
      const { parseCapitalExpensesWorkbook } = await import('../lib/capital-expenses-excel'); const imported = parseCapitalExpensesWorkbook(isPdf(file) ? await (await import('../lib/property-report-pdf')).reportPdfToWorkbook(file) : await file.arrayBuffer());
      setCapitalExpenses(imported); preserveSource('capital-expenses', file); setNotice(`Loaded ${imported.length} Capital Expenses items from ${file.name}.`); setActiveTab('capitalExpenses');
    } catch (error) { setNotice(`Could not read the Capital Expenses report: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const handleCapitalExpensesFile = (event: ChangeEvent<HTMLInputElement>) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importCapitalExpensesFile(file); };
  const replaceMarketValues = (kind: MarketValueSource, incoming: MarketValueRecord[]) => {
    setMarketValues((current) => {
      if (current.some((record) => (record.sourceKind ?? 'legacy') === kind) && !window.confirm(`Replace the existing ${kind.replace(/-/g, ' ')} valuation data? Other valuation types will remain.`)) return current;
      return [...current.filter((record) => (record.sourceKind ?? 'legacy') !== kind), ...incoming.map((record) => ({ ...record, id: makeId('market-value'), sourceKind: kind, selected: !current.some((existing) => propertyMatches(existing.property, record.property) && existing.selected) }))];
    });
  };
  const importMarketValueFile = async (file: File) => {
    try {
      if (!groupWorkbook) throw new Error('Upload the Groups workbook before importing Market Value data. It defines the property list this report must match.');
      const sourceKind = marketValueSourceRef.current;
      const parsed = parseMarketValueWorkbook(isPdf(file) ? await (await import('../lib/property-report-pdf')).reportPdfToWorkbook(file) : await file.arrayBuffer(), sourceKind).map((record) => ({ ...record, provider: sourceKind === 'city-appraised' ? 'AppFolio / City assessment' : file.name, valueType: MARKET_SOURCE_LABEL[sourceKind] }));
      const groupProperties = [...groups.flatMap((group) => group.members.map((member) => member.property)), ...groupWorkbook.individualProperties.map((member) => member.property)];
      const { imported, omitted, missingGroupProperties } = matchMarketValueRecordsToGroups(parsed, groupProperties);
      setMarketValueImportReport({ fileName: file.name, sourceKind, omitted, missingGroupProperties });
      setActiveTab('marketValue');
      if (!imported.length) { setNotice(`No Market Value records were loaded from ${file.name}. All ${omitted.length} upload row${omitted.length === 1 ? '' : 's'} did not match the Groups workbook; see the reconciliation report.`); return; }
      replaceMarketValues(sourceKind, imported); preserveSource('market-value', file);
      const reconciliationSummary = sourceKind === 'city-appraised'
        ? `${missingGroupProperties.length} Groups propert${missingGroupProperties.length === 1 ? 'y' : 'ies'} with no uploaded value.`
        : `${omitted.length} unmatched upload row${omitted.length === 1 ? '' : 's'} and ${missingGroupProperties.length} Groups propert${missingGroupProperties.length === 1 ? 'y' : 'ies'} with no uploaded value.`;
      setNotice(`Loaded ${imported.length} ${sourceKind.replace(/-/g, ' ')} value${imported.length === 1 ? '' : 's'} from ${file.name}.${omitted.length || missingGroupProperties.length ? ` See the reconciliation report for ${reconciliationSummary}` : ''}`);
    } catch (error) { setNotice(`Could not read the Market Value report: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const handleMarketValueFile = (event: ChangeEvent<HTMLInputElement>) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importMarketValueFile(file); };
  const beginIncomeExpensesUpload = () => incomeExpensesFileRef.current?.click();
  const importIncomeExpensesFile = async (file: File) => {
    try {
      const { parseIncomeExpensesWorkbook } = await import('../lib/income-expenses-excel');
      const imported = parseIncomeExpensesWorkbook(isPdf(file) ? await (await import('../lib/property-report-pdf')).reportPdfToWorkbook(file) : await file.arrayBuffer()).map((record) => ({ ...record, reportDate: record.reportDate || reportDateFromFileName(file.name) }));
      setIncomeExpenses(imported); preserveSource('income-expenses', file); setNotice(`Loaded Income & Expenses for ${imported.length} ${imported.length === 1 ? 'property' : 'properties'} from ${file.name}.`); setActiveTab('incomeExpenses');
    } catch (error) { setNotice(`Could not read the AppFolio Income & Expenses report: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const handleIncomeExpensesFile = (event: ChangeEvent<HTMLInputElement>) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importIncomeExpensesFile(file); };

  const importReturns = async (files: File[]) => {
    if (!files.length || isImporting) return;
    setIsImporting(true); setImportProgress(null); setImportError(null); setActiveTab('data'); setNotice(`Reading ${files.length} tax ${files.length === 1 ? 'return' : 'returns'} locally…`);
    try {
      const result = await extractTaxReturnSchedules(files, setImportProgress);
      if (result.taxYears.length) setTaxYear(result.taxYears.at(-1)!);
      const importedAt = Date.now();
      const extracted = result.schedules.map((schedule) => ({ id: makeId('property'), property: schedule.property, entity: schedule.entity, source: schedule.source, importedAt: schedule.sourceModifiedAt || importedAt, schedules: schedule.schedules.map((component) => ({ ...component, id: makeId('component') })) }));
      if (!extracted.length) {
        const fileNames = new Set(files.map((file) => file.name));
        setDocuments((current) => current.filter((name) => !fileNames.has(name)));
        setWarnings((current) => current.filter((warning) => !files.some((file) => warning.startsWith(file.name))));
        setSourceReports((current) => current.filter((report) => report.kind !== 'tax-returns' || !fileNames.has(report.name)));
        void Promise.all(files.map((file) => deleteSourceReport(sourceId('tax-returns', file))));
        setWarnings((current) => [...current, ...result.warnings]);
        setNotice('No property depreciation schedules were found. This return was not retained, so you can upload another return or use Clear All at any time.');
        return;
      }
      files.forEach((file) => preserveSource('tax-returns', file));
      // Keep one schedule per property across all imports. The more recent tax
      // return wins even when the filing entity spelling has changed.
      setProperties((current) => {
        const newest = new Map<string, PropertySchedule>();
        for (const schedule of [...current, ...extracted]) {
          const key = propertyKey(schedule.property);
          const existing = newest.get(key);
          if (!existing || (schedule.importedAt ?? 0) >= (existing.importedAt ?? 0)) newest.set(key, schedule);
        }
        return [...newest.values()];
      });
      setDocuments((current) => [...current.filter((name) => !result.sourceFiles.includes(name)), ...result.sourceFiles]);
      setWarnings((current) => [...current.filter((warning) => !result.sourceFiles.some((name) => warning.startsWith(name))), ...result.warnings]);
      setNotice(extracted.length ? `Extracted ${extracted.length} property ${extracted.length === 1 ? 'schedule' : 'schedules'}. Group membership is matched from the Groups workbook.` : 'No property depreciation schedules could be extracted from the selected PDFs.');
    } catch (error) { const message = `Could not read the selected return: ${error instanceof Error ? error.message : String(error)}`; setNotice(message); setImportError(message); }
    finally { setIsImporting(false); setImportProgress(null); }
  };

  const handleFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    void importReturns(files);
  };

  const isPdf = (file: File) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  const isSpreadsheet = (file: File) => /\.(xlsx|xls|csv)$/i.test(file.name) || /(?:spreadsheet|excel|csv)/i.test(file.type);
  const dragHasFiles = (event: DragEvent) => Array.from(event.dataTransfer.types).includes('Files');
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => { if (!dragHasFiles(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; if (!dragActive) setDragActive(true); };
  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => { if (event.relatedTarget && event.currentTarget.contains(event.relatedTarget as Node)) return; setDragActive(false); };
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault(); setDragActive(false);
    const files = Array.from(event.dataTransfer.files);
    if (activeTab === 'data') {
      const pdfs = files.filter(isPdf);
      if (!pdfs.length) { setNotice('Drop Form 1065 PDF files to import tax returns.'); return; }
      void importReturns(pdfs);
      return;
    }
    if (activeTab === 'groups') {
      const workbook = files.find(isSpreadsheet);
      if (!workbook) { setNotice('Drop a Groups Excel workbook to import property groups.'); return; }
      void importGroupsFile(workbook);
      return;
    }
    const report = files.find((file) => isPdf(file) || isSpreadsheet(file));
    if (!report) { setNotice(`Drop an Excel, CSV, or PDF report for ${DATA_TAB_DETAILS[activeTab].title}.`); return; }
    if (activeTab === 'occupancy') { void importOccupancyFile(report); return; }
    if (activeTab === 'loans') { void importLoansFile(report); return; }
    if (activeTab === 'capitalExpenses') { void importCapitalExpensesFile(report); return; }
    if (activeTab === 'incomeExpenses') { void importIncomeExpensesFile(report); return; }
    marketValueSourceRef.current = 'bov';
    void importMarketValueFile(report);
  };

  const exportToPartition = (announce = true) => {
    const groupFor = (name: string) => groups.find((group) => group.members.some((member) => propertyMatches(member.property, name)));
    const groupProperties = marketValueGroupProperties(groups, groupWorkbook);
    const hasGroupUniverse = groupProperties.length > 0;
    const permittedMarketValues = hasGroupUniverse ? matchMarketValueRecordsToGroups(marketValues, groupProperties).imported : marketValues;
    // The Groups workbook supplies the canonical property label. Every later
    // source is matched by address, so labels such as "AVE" and
    // "AVENUE MIAMI PAGE" cannot create an additional Partition card.
    const importedNames = hasGroupUniverse ? groupProperties : [
      ...properties.map((item) => item.property),
      ...occupancy.map((item) => item.property),
      ...loans.map((item) => item.property),
      ...capitalExpenses.map((item) => item.property),
      ...permittedMarketValues.map((item) => item.property),
      ...incomeExpenses.map((item) => item.property),
    ];
    const names = importedNames.filter(Boolean).reduce<string[]>((unique, name) => {
      if (!unique.some((current) => propertyMatches(current, name))) unique.push(name);
      return unique;
    }, []);
    if (!names.length) { if (announce) setNotice('Upload at least one Data report before sending values to the Partition Tool.'); return; }
    dispatch({ type: 'settings/depreciationYear', value: taxYear });
    if (hasGroupUniverse) state.properties.filter((property) => property.dataManaged === 'data' && !groupProperties.some((name) => propertyMatches(name, property.name))).forEach((property) => dispatch({ type: 'property/delete', id: property.id }));
    for (const name of names) {
      const latestTax = latestTaxSchedule(properties, name); const taxTotal = latestTax ? totals([latestTax]) : { basis: 0, depreciation: 0 };
      const member = groups.flatMap((group) => group.members).find((item) => propertyMatches(item.property, name)) ?? groupWorkbook?.individualProperties.find((item) => propertyMatches(item.property, name));
      const occupancyRecord = occupancy.find((item) => propertyMatches(item.property, name)); const loanItems = loans.filter((item) => propertyMatches(item.property, name)).map(normalizeLoanRecordTerms);
      const loanBalance = loanItems.reduce((sum, item) => sum + item.outstandingBalance, 0);
      const loansWithRates = loanItems.filter((item) => typeof item.interestRate === 'number');
      const weightedLoanRateBalance = loansWithRates.reduce((sum, item) => sum + item.outstandingBalance, 0);
      const weightedLoanRate = weightedLoanRateBalance ? loansWithRates.reduce((sum, item) => sum + item.outstandingBalance * (item.interestRate ?? 0), 0) / weightedLoanRateBalance : null;
      const residualTerms = loanItems.map((item) => item.residualTermYears).filter((term): term is number => typeof term === 'number');
      const interestOnlyPeriods = loanItems.map((item) => item.interestOnlyYears ?? 0);
      const amortizationPeriods = loanItems.map((item) => item.amortizationPeriod).filter((period): period is number => typeof period === 'number' && period > 0);
      const capex = capitalExpenses.filter((item) => propertyMatches(item.property, name)).reduce((sum, item) => sum + item.approximateCost, 0); const market = permittedMarketValues.find((item) => item.selected && propertyMatches(item.property, name)) ?? permittedMarketValues.find((item) => !item.sourceKind && propertyMatches(item.property, name)); const incomeExpense = incomeExpenses.find((item) => propertyMatches(item.property, name)); const group = groupFor(name);
      const patch = { dataManaged: 'data' as const, groupName: group?.name ?? '', owner: latestTax?.entity || member?.entity || '', remainingBasis: latestTax ? taxTotal.basis : null, depreciation: latestTax ? taxTotal.depreciation : null, zoning: member?.zoning ?? '', cert40yr: member?.cert40yr ?? '', occupancyPct: occupancyRecord?.units ? (occupancyRecord.occupiedUnits / occupancyRecord.units) * 100 : null, loanBal: loanItems.length ? loanBalance : 0, loanRate: weightedLoanRate, amortPeriod: amortizationPeriods.length ? Math.max(...amortizationPeriods) : 30, ioYears: loanItems.length ? Math.max(...interestOnlyPeriods) : 0, loanTerm: residualTerms.length ? Math.min(...residualTerms) : null, monthlyPmt: loanItems.length ? loanItems.reduce((sum, item) => sum + item.monthlyDebtService, 0) : 0, capex: capex || null, marketVal: market?.marketValue ?? null, noi: incomeExpense?.noi ?? null };
      const matches = state.properties.filter((property) => propertyMatches(property.name, name));
      const match = matches.find((property) => propertyKey(property.name) === propertyKey(name)) ?? matches[0];
      if (match) {
        dispatch({ type: 'property/update', id: match.id, patch });
        // Clean up historical duplicates created before address-variant matching.
        matches.filter((property) => property.id !== match.id).forEach((property) => dispatch({ type: 'property/delete', id: property.id }));
      }
      else dispatch({ type: 'property/add', input: { name, ...patch } });
    }
    if (announce) setNotice(`Sent ${names.length} individual properties and group metadata to the Partition Tool for ${taxYear}.`);
  };

  // The Groups workbook is the source of the Partition hierarchy. Rebuild its
  // cards whenever Data is restored or changed, so a browser refresh never
  // leaves Groups visible in Data but missing from Partition.
  useEffect(() => {
    if (!restored || (!groups.length && !groupWorkbook)) return;
    exportToPartition(false);
  }, [restored, taxYear, groups, groupWorkbook, properties, occupancy, loans, capitalExpenses, marketValues, incomeExpenses]);

  const clearGroups = () => {
    if ((groups.length || properties.length || groupWorkbook) && !window.confirm('Clear all imported Groups and tax-return data? This cannot be undone.')) return;
    dispatch({ type: 'properties/clearDataManaged' });
    setGroups([]); setProperties([]); setGroupWorkbook(null); setDocuments([]); setWarnings([]); setExpandedGroups(new Set()); setCollapsedProperties(new Set()); setSourceReports((current) => current.filter((item) => item.kind !== 'groups' && item.kind !== 'tax-returns')); void Promise.all([deleteSourceReports('groups'), deleteSourceReports('tax-returns')]);
    setNotice('Groups data cleared. Upload a Groups workbook to begin.');
  };

  const clearTaxReturns = () => {
    const hasTaxReturnData = Boolean(properties.length || documents.length || warnings.length || sourceReports.some((item) => item.kind === 'tax-returns'));
    if (hasTaxReturnData && !window.confirm('Clear all imported tax-return data and retained tax-return files? Groups are kept. This cannot be undone.')) return;
    setProperties([]); setDocuments([]); setWarnings([]); setExpandedGroups(new Set()); setCollapsedProperties(new Set()); setSourceReports((current) => current.filter((item) => item.kind !== 'tax-returns')); void deleteSourceReports('tax-returns');
    setNotice('Tax-return data cleared. Upload the Form 1065 packages to begin again.');
  };
  const expandAll = () => { setExpandedGroups(new Set(groups.map((group) => group.id))); setCollapsedProperties(new Set()); };
  const collapseAll = () => { setExpandedGroups(new Set()); setCollapsedProperties(new Set(properties.map((property) => property.id))); };

  const exportDepreciationWorkbook = async () => {
    const { downloadDepreciationWorkbook } = await import('../lib/groups-excel');
    const assignments = groupAssignments(groups, properties);
    const rows = properties.map((property) => ({ group: groups.find((group) => group.id === assignments.get(property.id))?.name ?? '', property: property.property, entity: property.entity, source: property.source, schedules: property.schedules }));
    downloadDepreciationWorkbook(taxYear, groupExportRecords(rows, groups).map(({ group, record }) => ({ ...record, group })));
    setDataOutputOpen(false);
  };

  const exportGroupsWorkbook = async () => {
    const { downloadGroupsWorkbook } = await import('../lib/groups-excel');
    downloadGroupsWorkbook(groups, groupWorkbook?.individualProperties ?? []);
    setGroupsOutputOpen(false);
  };
  const printDataWorkspace = () => {
    document.body.dataset.printMode = 'data';
    window.addEventListener('afterprint', () => { delete document.body.dataset.printMode; }, { once: true });
    window.print();
  };

  const clearOccupancy = () => {
    if (occupancy.length && !window.confirm('Clear all imported occupancy data? This cannot be undone.')) return;
    setOccupancy([]); setOccupancyExpanded(new Set()); setOccupancyCollapsed(new Set()); setSourceReports((current) => current.filter((item) => item.kind !== 'occupancy')); void deleteSourceReports('occupancy'); setNotice('Occupancy data cleared. Upload a rent roll to begin again.');
  };
  const clearLoans = () => {
    if (loans.length && !window.confirm('Clear all imported loan data? This cannot be undone.')) return;
    setLoans([]); setLoansExpanded(new Set()); setLoansCollapsed(new Set()); setSourceReports((current) => current.filter((item) => item.kind !== 'loans')); void deleteSourceReports('loans'); setNotice('Loan data cleared. Upload a loan schedule to begin again.');
  };
  const exportOccupancyWorkbook = async () => {
    const { downloadOccupancyWorkbook } = await import('../lib/occupancy-excel');
    downloadOccupancyWorkbook(groupExportRecords(occupancy, groups)); setOccupancyOutputOpen(false);
  };
  const exportLoansWorkbook = async () => {
    const { downloadLoansWorkbook } = await import('../lib/loans-excel');
    downloadLoansWorkbook(groupExportRecords(loans, groups)); setLoansOutputOpen(false);
  };
  const clearCapitalExpenses = () => { if (capitalExpenses.length && !window.confirm('Clear all imported Capital Expenses data? This cannot be undone.')) return; setCapitalExpenses([]); setCapitalExpensesExpanded(new Set()); setCapitalExpensesCollapsed(new Set()); setSourceReports((current) => current.filter((item) => item.kind !== 'capital-expenses')); void deleteSourceReports('capital-expenses'); setNotice('Capital Expenses data cleared.'); };
  const clearMarketValues = () => { if (marketValues.length && !window.confirm('Clear all imported Market Value data? This cannot be undone.')) return; setMarketValues([]); setMarketValueImportReport(null); setMarketValueExpanded(new Set()); setSourceReports((current) => current.filter((item) => item.kind !== 'market-value')); void deleteSourceReports('market-value'); setNotice('Market Value data cleared.'); };
  const clearIncomeExpenses = () => { if (incomeExpenses.length && !window.confirm('Clear all imported Income & Expenses data? This cannot be undone.')) return; setIncomeExpenses([]); setIncomeExpensesExpanded(new Set()); setIncomeExpensesCollapsed(new Set()); setSourceReports((current) => current.filter((item) => item.kind !== 'income-expenses')); void deleteSourceReports('income-expenses'); setNotice('Income & Expenses data cleared.'); };
  const marketValuePropertyNames = marketValueGroupProperties(groups, groupWorkbook);
  const marketValueExpansionTargets = [...groups.map((group) => group.id), ...marketValuePropertyNames.filter((property) => !groups.some((group) => group.members.some((member) => propertyMatches(member.property, property)))).map(marketValuePropertyExpansionId)];
  const capitalExpensesUngroupedKeys = capexProperties(capitalExpenses).filter((property) => !groups.some((group) => group.members.some((member) => propertyMatches(member.property, property.property)))).map((property) => propertyKey(property.property));
  const loansUngroupedKeys = loanProperties(loans).filter((property) => !groups.some((group) => group.members.some((member) => propertyMatches(member.property, property.property)))).map((property) => propertyKey(property.property));
  const incomeExpensesUngroupedKeys = uniquePropertyNames(incomeExpenses.filter((record) => !groups.some((group) => group.members.some((member) => propertyMatches(member.property, record.property)))).map((record) => record.property)).map(propertyKey);
  const exportCapitalExpensesWorkbook = async () => { const { downloadCapitalExpensesWorkbook } = await import('../lib/capital-expenses-excel'); downloadCapitalExpensesWorkbook(groupExportRecords(capitalExpenses, groups)); setCapitalExpensesOutputOpen(false); };
  const exportMarketValueWorkbook = async () => { const { downloadMarketValueWorkbook } = await import('../lib/market-value-excel'); downloadMarketValueWorkbook(marketValues, groupExportRecords(marketValuePropertyNames.map((property) => ({ property })), groups)); setMarketValueOutputOpen(false); };
  const exportIncomeExpensesWorkbook = async () => { const { downloadIncomeExpensesWorkbook } = await import('../lib/income-expenses-excel'); downloadIncomeExpensesWorkbook(groupExportRecords(incomeExpenses, groups)); setIncomeExpensesOutputOpen(false); };

  const assignments = groupAssignments(groups, properties);
  const hasTaxReturnData = Boolean(properties.length || documents.length || warnings.length || sourceReports.some((item) => item.kind === 'tax-returns'));
  const toggleExpanded = (id: string) => setExpandedGroups((current) => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const togglePropertyCollapsed = (id: string) => setCollapsedProperties((current) => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const toggleOccupancyExpanded = (id: string) => setOccupancyExpanded((current) => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const toggleOccupancyCollapsed = (property: string) => setOccupancyCollapsed((current) => { const next = new Set(current); const key = propertyKey(property); next.has(key) ? next.delete(key) : next.add(key); return next; });
  const expandAllOccupancy = () => { setOccupancyExpanded(new Set(groups.map((group) => group.id))); setOccupancyCollapsed(new Set()); };
  const collapseAllOccupancy = () => { setOccupancyExpanded(new Set()); setOccupancyCollapsed(new Set(occupancy.map((record) => propertyKey(record.property)))); };
  const toggleLoansExpanded = (id: string) => setLoansExpanded((current) => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const toggleLoansCollapsed = (property: string) => setLoansCollapsed((current) => { const next = new Set(current); const key = propertyKey(property); next.has(key) ? next.delete(key) : next.add(key); return next; });
  const expandAllLoans = () => { setLoansExpanded(new Set(groups.map((group) => group.id))); setLoansCollapsed(new Set()); };
  const collapseAllLoans = () => { setLoansExpanded(new Set()); setLoansCollapsed(new Set(loansUngroupedKeys)); };
  const toggleCapitalExpensesExpanded = (id: string) => setCapitalExpensesExpanded((current) => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const toggleCapitalExpensesCollapsed = (property: string) => setCapitalExpensesCollapsed((current) => { const next = new Set(current); const key = propertyKey(property); next.has(key) ? next.delete(key) : next.add(key); return next; });
  const expandAllCapitalExpenses = () => { setCapitalExpensesExpanded(new Set(groups.map((group) => group.id))); setCapitalExpensesCollapsed(new Set()); };
  const collapseAllCapitalExpenses = () => { setCapitalExpensesExpanded(new Set()); setCapitalExpensesCollapsed(new Set(capitalExpensesUngroupedKeys)); };
  const toggleMarketValueExpanded = (id: string) => setMarketValueExpanded((current) => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const toggleIncomeExpensesExpanded = (id: string) => setIncomeExpensesExpanded((current) => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const toggleIncomeExpensesCollapsed = (property: string) => setIncomeExpensesCollapsed((current) => { const next = new Set(current); const key = propertyKey(property); next.has(key) ? next.delete(key) : next.add(key); return next; });
  const expandAllIncomeExpenses = () => { setIncomeExpensesExpanded(new Set(groups.map((group) => group.id))); setIncomeExpensesCollapsed(new Set()); };
  const collapseAllIncomeExpenses = () => { setIncomeExpensesExpanded(new Set()); setIncomeExpensesCollapsed(new Set(incomeExpensesUngroupedKeys)); };
  const dropPrompt = ({
    groups: { title: 'Drop Groups Excel Workbook to Import', detail: 'Excel or CSV · read locally in your browser' },
    data: { title: 'Drop Tax Return PDFs to Import', detail: 'Form 1065 packages · read locally in your browser' },
    occupancy: { title: 'Drop Occupancy Report to Import', detail: 'Excel, CSV, or PDF · read locally in your browser' },
    loans: { title: 'Drop Loan Report to Import', detail: 'Excel, CSV, or PDF · read locally in your browser' },
    capitalExpenses: { title: 'Drop Capital Expenses Report to Import', detail: 'Excel, CSV, or PDF · read locally in your browser' },
    incomeExpenses: { title: 'Drop Income & Expenses Report to Import', detail: 'Excel, CSV, or PDF · read locally in your browser' },
    marketValue: { title: 'Drop Market Value Report to Import', detail: 'Excel, CSV, or PDF · read locally in your browser' },
  } satisfies Record<Tab, { title: string; detail: string }>)[activeTab];

  // Owner filter (shared with the Partition page): show only the chosen partnership's groups and properties.
  const ownerFilter = state.ownerFilter;
  const groupedMembers = [...groups.flatMap((group) => group.members), ...(groupWorkbook?.individualProperties ?? [])];
  const entityFor = (name: string) => latestTaxSchedule(properties, name)?.entity || groupedMembers.find((member) => propertyMatches(member.property, name))?.entity || '';
  const shows = (name: string) => ownerVisible(ownerFilter, entityFor(name));
  const pick = <T extends { property: string }>(rows: T[]): T[] => ownerFilter === 'all' ? rows : rows.filter((row) => shows(row.property));
  const viewGroups = ownerFilter === 'all' ? groups : groups.filter((group) => group.members.some((member) => shows(member.property)));
  const viewWorkbook = groupWorkbook && ownerFilter !== 'all' ? { ...groupWorkbook, individualProperties: pick(groupWorkbook.individualProperties) } : groupWorkbook;
  const viewProperties = ownerFilter === 'all' ? properties : properties.filter((property) => ownerVisible(ownerFilter, property.entity));

  return <div className="min-h-screen bg-bg text-text relative" onDragOver={handleDragOver} onDragEnter={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
    <div className="data-controls-sticky">
    <DataWorkflowTabs activeTab={activeTab} onSelect={setActiveTab} />
    {dragActive && <div className="fixed inset-0 z-40 pointer-events-none bg-a/10 flex items-center justify-center p-8" aria-hidden="true"><div className="border-[3px] border-dashed border-a rounded-md bg-surface px-10 py-8 text-center shadow-xl"><div className="font-serif text-[1.4rem] font-bold">{dropPrompt.title}</div><div className="mt-1 font-mono text-[.66rem] uppercase tracking-[.07em] text-muted">{dropPrompt.detail}</div></div></div>}
    <header className="flex flex-wrap items-center justify-between gap-3 bg-hdr-bg border-b-[3px] border-a px-7 py-[13px]"><div><h1 className="font-serif text-[1.15rem] font-bold text-hdr-text">Real Estate Partition Tool</h1><div className="font-mono text-[0.62rem] uppercase tracking-[0.12em] text-hdr-accent mt-1">Groups · Tax Basis Schedule · Per-Property Depreciation</div></div><div className="flex overflow-hidden rounded bg-hdr-input-bg border border-hdr-input-brd" role="group" aria-label="Theme">{(['light', 'dark'] as const).map((theme) => <button key={theme} type="button" onClick={() => dispatch({ type: 'theme/set', theme })} className={`font-mono text-[0.62rem] tracking-[0.08em] uppercase px-[11px] py-[5px] cursor-pointer ${state.theme === theme ? 'bg-a text-white' : 'text-hdr-muted'}`}>{theme === 'light' ? '☼ Light' : '☾ Dark'}</button>)}</div></header>
    <div className="flex flex-wrap items-center gap-3 bg-surface border-b border-border px-7 py-2.5"><input ref={returnFileRef} className="hidden" type="file" accept="application/pdf,.pdf" multiple onChange={(event) => void handleFiles(event)} />{activeTab === 'groups' && <><button type="button" className="tool-btn tool-btn-primary" onClick={() => groupsFileRef.current?.click()}>↑ Upload Groups Excel</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!groups.length && !groupWorkbook?.individualProperties.length} onClick={() => setGroupsOutputOpen(true)}>▣ Print / Export</button><button type="button" className="tool-btn tool-btn-danger" onClick={clearGroups}>▣ Clear All</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!groups.length} onClick={() => setGroupsCollapsed(false)}>▾ Expand</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!groups.length} onClick={() => setGroupsCollapsed(true)}>▴ Collapse</button><OwnerFilterSelect labelClassName="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted" /><span className="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted">Sort</span>{([['name', 'Name'], ['zoning', 'Zoning'], ['cert40yr', 'Next 40-Yr Cert']] as const).map(([key, label]) => { const active = groupsSort.key === key; return <button key={key} type="button" className={`sort-btn ${active ? 'sort-btn-active' : ''}`} onClick={() => setGroupsSort((current) => current.key === key ? { ...current, asc: !current.asc } : { key, asc: true })}><span>{label}</span><span className="text-[.75rem]">{active && !groupsSort.asc ? '↓' : '↑'}</span></button>; })}</>}{activeTab === 'data' && <><button type="button" className="tool-btn tool-btn-primary disabled:opacity-50" disabled={isImporting} onClick={() => returnFileRef.current?.click()}>{isImporting ? 'Reading tax returns…' : '↑ Upload tax return PDFs'}</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!properties.length} onClick={() => setDataOutputOpen(true)}>▣ Print / Export</button><button type="button" className="tool-btn tool-btn-danger disabled:opacity-40" disabled={!hasTaxReturnData} onClick={clearTaxReturns}>▣ Clear All</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!properties.length} onClick={expandAll}>▾ Expand</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!properties.length} onClick={collapseAll}>▴ Collapse</button><OwnerFilterSelect labelClassName="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted" /><span className="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted">Sort</span><button type="button" className="sort-btn sort-btn-active" onClick={() => setDataSortAsc((current) => !current)}><span>Name</span><span className="text-[.75rem]">{dataSortAsc ? '↑' : '↓'}</span></button></>}</div>
    {(activeTab === 'occupancy' || activeTab === 'loans' || activeTab === 'capitalExpenses' || activeTab === 'marketValue' || activeTab === 'incomeExpenses') && <div className="flex flex-wrap items-center gap-3 bg-surface border-b border-border px-7 py-2.5">
      {activeTab === 'occupancy' && <><button type="button" className="tool-btn tool-btn-primary" onClick={() => occupancyFileRef.current?.click()}>↑ Upload Rent Roll</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!occupancy.length} onClick={() => setOccupancyOutputOpen(true)}>▣ Print / Export</button><button type="button" className="tool-btn tool-btn-danger disabled:opacity-40" disabled={!occupancy.length} onClick={clearOccupancy}>▣ Clear All</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!occupancy.length} onClick={expandAllOccupancy}>▾ Expand</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!occupancy.length} onClick={collapseAllOccupancy}>▴ Collapse</button><OwnerFilterSelect labelClassName="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted" /><span className="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted">Sort</span>{([['name', 'Name'], ['occupancy', 'Occupancy']] as const).map(([key, label]) => { const active = occupancySort.key === key; return <button key={key} type="button" className={'sort-btn ' + (active ? 'sort-btn-active' : '')} onClick={() => setOccupancySort((current) => current.key === key ? { ...current, asc: !current.asc } : { key, asc: key === 'name' })}>{label} {active ? (occupancySort.asc ? '↑' : '↓') : '↕'}</button>; })}</>}
      {activeTab === 'loans' && <><button type="button" className="tool-btn tool-btn-primary" onClick={() => loansFileRef.current?.click()}>↑ Upload Loan Report</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!loans.length} onClick={() => setLoansOutputOpen(true)}>▣ Print / Export</button><button type="button" className="tool-btn tool-btn-danger disabled:opacity-40" disabled={!loans.length} onClick={clearLoans}>▣ Clear All</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!loans.length && !groups.length && !groupWorkbook?.individualProperties.length} onClick={expandAllLoans}>▾ Expand</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!loans.length && !groups.length && !groupWorkbook?.individualProperties.length} onClick={collapseAllLoans}>▴ Collapse</button><OwnerFilterSelect labelClassName="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted" /><span className="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted">Sort</span><button type="button" className="sort-btn sort-btn-active" onClick={() => setLoansSortAsc((current) => !current)}>Name {loansSortAsc ? '↑' : '↓'}</button></>}
      {activeTab === 'capitalExpenses' && <><button type="button" className="tool-btn tool-btn-primary" onClick={() => capitalExpensesFileRef.current?.click()}>↑ Upload CapEx Report</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!capitalExpenses.length} onClick={() => setCapitalExpensesOutputOpen(true)}>▣ Print / Export</button><button type="button" className="tool-btn tool-btn-danger disabled:opacity-40" disabled={!capitalExpenses.length} onClick={clearCapitalExpenses}>▣ Clear All</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!capitalExpenses.length} onClick={expandAllCapitalExpenses}>▾ Expand</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!capitalExpenses.length} onClick={collapseAllCapitalExpenses}>▴ Collapse</button><OwnerFilterSelect labelClassName="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted" /><span className="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted">Sort</span><button type="button" className="sort-btn sort-btn-active" onClick={() => setCapitalExpensesSortAsc((current) => !current)}>Name {capitalExpensesSortAsc ? '↑' : '↓'}</button></>}
      {activeTab === 'marketValue' && <><button type="button" className="tool-btn tool-btn-primary" onClick={() => setMarketUploadChoiceOpen(true)}>↑ Upload Market Value</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!marketValues.length} onClick={() => setMarketValueOutputOpen(true)}>▣ Print / Export</button><button type="button" className="tool-btn tool-btn-danger disabled:opacity-40" disabled={!marketValues.length} onClick={clearMarketValues}>▣ Clear All</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!marketValueExpansionTargets.length} onClick={() => setMarketValueExpanded(new Set(marketValueExpansionTargets))}>▾ Expand</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!marketValueExpansionTargets.length} onClick={() => setMarketValueExpanded(new Set())}>▴ Collapse</button><OwnerFilterSelect labelClassName="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted" /><span className="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted">Sort</span>{([['name', 'Name'], ['marketValue', 'Market Value']] as const).map(([key, label]) => { const active = marketValueSort.key === key; return <button key={key} type="button" className={`sort-btn ${active ? 'sort-btn-active' : ''}`} onClick={() => setMarketValueSort((current) => current.key === key ? { ...current, asc: !current.asc } : { key, asc: key === 'name' })}>{label} {active ? (marketValueSort.asc ? '↑' : '↓') : '↕'}</button>; })}</>}
      {activeTab === 'incomeExpenses' && <><button type="button" className="tool-btn tool-btn-primary" onClick={beginIncomeExpensesUpload}>↑ Upload AppFolio T12 Report</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!incomeExpenses.length} onClick={() => setIncomeExpensesOutputOpen(true)}>▣ Print / Export</button><button type="button" className="tool-btn tool-btn-danger disabled:opacity-40" disabled={!incomeExpenses.length} onClick={clearIncomeExpenses}>▣ Clear All</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!incomeExpenses.length} onClick={expandAllIncomeExpenses}>▾ Expand</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!incomeExpenses.length} onClick={collapseAllIncomeExpenses}>▴ Collapse</button><OwnerFilterSelect labelClassName="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted" /><span className="font-mono uppercase text-[.7rem] tracking-[.06em] text-muted">Sort</span>{([['name', 'Name'], ['income', 'Income'], ['expenses', 'Expenses'], ['noi', 'NOI']] as const).map(([key, label]) => { const active = incomeExpensesSort.key === key; return <button key={key} type="button" className={`sort-btn ${active ? 'sort-btn-active' : ''}`} onClick={() => setIncomeExpensesSort((current) => current.key === key ? { ...current, asc: !current.asc } : { key, asc: key === 'name' })}>{label} {active ? (incomeExpensesSort.asc ? '↑' : '↓') : '↕'}</button>; })}</>}
    </div>}
    </div>
    <input ref={groupsFileRef} className="hidden" type="file" accept=".xlsx,.xls,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" onChange={(event) => void handleGroupsFile(event)} />
    <input ref={occupancyFileRef} className="hidden" type="file" accept=".xlsx,.xls,.csv,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" onChange={(event) => void handleOccupancyFile(event)} />
    <input ref={loansFileRef} className="hidden" type="file" accept=".xlsx,.xls,.csv,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" onChange={(event) => void handleLoansFile(event)} />
    <input ref={capitalExpensesFileRef} className="hidden" type="file" accept=".xlsx,.xls,.csv,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" onChange={(event) => void handleCapitalExpensesFile(event)} />
    <input ref={marketValueFileRef} className="hidden" type="file" accept=".xlsx,.xls,.csv,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" onChange={(event) => void handleMarketValueFile(event)} />
    <input ref={incomeExpensesFileRef} className="hidden" type="file" accept=".xlsx,.xls,.csv,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" onChange={(event) => void handleIncomeExpensesFile(event)} />
    <main className="max-w-none mx-0 px-6 py-5">
      <nav className="flex flex-wrap gap-4 border-b border-border mb-5" aria-label="Data workflow"><TabButton active={activeTab === 'groups'} onClick={() => setActiveTab('groups')} number="1" label="Groups" /><TabButton active={activeTab === 'data'} onClick={() => setActiveTab('data')} number="2" label="Remaining Tax Basis" /><TabButton active={activeTab === 'occupancy'} onClick={() => setActiveTab('occupancy')} number="3" label="Occupancy" /><TabButton active={activeTab === 'loans'} onClick={() => setActiveTab('loans')} number="4" label="Loans" /><TabButton active={activeTab === 'capitalExpenses'} onClick={() => setActiveTab('capitalExpenses')} number="5" label="Capital Expenses" /><TabButton active={activeTab === 'incomeExpenses'} onClick={() => setActiveTab('incomeExpenses')} number="6" label="Income & Expenses" /><TabButton active={activeTab === 'marketValue'} onClick={() => setActiveTab('marketValue')} number="7" label="Market Value" /></nav>
      <DataTabOverview activeTab={activeTab} />
      <SourceReports reports={sourceReports} activeTab={activeTab} />
      <div className="mb-4 border border-border bg-surface2 px-4 py-2.5 text-center font-mono text-[.68rem] text-muted" role="status">{notice}</div>
      <DataTabGuidance activeTab={activeTab} />
      {activeTab === 'groups' && <GroupsTabView groups={viewGroups} groupWorkbook={viewWorkbook} sort={groupsSort} collapsed={groupsCollapsed} onUpdate={updateGroup} />}
      {activeTab === 'data' && <DataTabView taxYear={taxYear} setTaxYear={setTaxYear} properties={viewProperties} groups={viewGroups} assignments={assignments} sortAsc={dataSortAsc} importing={isImporting} progress={importProgress} importError={importError} importReport={taxReturnImportReport} onUpload={() => returnFileRef.current?.click()} expandedGroups={expandedGroups} collapsedProperties={collapsedProperties} warnings={warnings} onToggleExpanded={toggleExpanded} onTogglePropertyCollapsed={togglePropertyCollapsed} onUpdateProperty={updateProperty} onUpdateComponent={updateComponent} onGoGroups={() => setActiveTab('groups')} />}
      {activeTab === 'occupancy' && <OccupancyTabView records={pick(occupancy)} groups={viewGroups} expandedGroups={occupancyExpanded} collapsedProperties={occupancyCollapsed} sort={occupancySort} onToggleGroup={toggleOccupancyExpanded} onToggleProperty={toggleOccupancyCollapsed} onUpload={() => occupancyFileRef.current?.click()} />}
      {activeTab === 'loans' && <LoansTabView records={pick(loans)} groups={viewGroups} individualProperties={viewWorkbook?.individualProperties ?? []} expandedGroups={loansExpanded} collapsedProperties={loansCollapsed} sortAsc={loansSortAsc} onToggleGroup={toggleLoansExpanded} onToggleProperty={toggleLoansCollapsed} onUpload={() => loansFileRef.current?.click()} />}
      {activeTab === 'capitalExpenses' && <CapitalExpensesTabView records={pick(capitalExpenses)} groups={viewGroups} expandedGroups={capitalExpensesExpanded} collapsedProperties={capitalExpensesCollapsed} sortAsc={capitalExpensesSortAsc} onToggleGroup={toggleCapitalExpensesExpanded} onToggleProperty={toggleCapitalExpensesCollapsed} onUpload={() => capitalExpensesFileRef.current?.click()} />}
      {activeTab === 'marketValue' && (showMarketMockup ? <MarketValueLayoutMockup /> : <MarketValueWorkspace records={pick(marketValues)} incomeRecords={pick(incomeExpenses)} groups={viewGroups} individualProperties={viewWorkbook?.individualProperties ?? []} importReport={marketValueImportReport} expandedGroups={marketValueExpanded} sort={marketValueSort} onToggleGroup={toggleMarketValueExpanded} onUpload={(kind) => { marketValueSourceRef.current = kind; marketValueFileRef.current?.click(); }} onAdd={(record) => setMarketValues((current) => { const exists = current.some((item) => propertyMatches(item.property, record.property) && (item.sourceKind ?? 'legacy') === record.sourceKind); if (exists && !window.confirm(`Replace the existing ${MARKET_SOURCE_LABEL[record.sourceKind ?? 'appraisal']} for ${record.property}?`)) return current; const remaining = current.filter((item) => !(propertyMatches(item.property, record.property) && (item.sourceKind ?? 'legacy') === record.sourceKind)); const selected = Boolean(record.selected) || !remaining.some((item) => propertyMatches(item.property, record.property) && item.selected); const updated = selected ? remaining.map((item) => propertyMatches(item.property, record.property) ? { ...item, selected: false } : item) : remaining; return [...updated, { ...record, id: makeId('market-value'), selected }]; })} onSelect={(choice) => setMarketValues((current) => current.map((record) => { if (!propertyMatches(record.property, choice.property)) return record; const sameChoice = choice.id ? record.id === choice.id : (record.sourceKind ?? 'legacy') === (choice.sourceKind ?? 'legacy'); return { ...record, selected: sameChoice }; }))} onRemove={(id) => setMarketValues((current) => current.filter((record) => record.id !== id))} />)}
      {activeTab === 'incomeExpenses' && <IncomeExpensesTabView records={pick(incomeExpenses)} groups={viewGroups} expandedGroups={incomeExpensesExpanded} collapsedProperties={incomeExpensesCollapsed} sort={incomeExpensesSort} onToggleGroup={toggleIncomeExpensesExpanded} onToggleProperty={toggleIncomeExpensesCollapsed} onUpload={beginIncomeExpensesUpload} />}
      <GroupsOutputDialog open={groupsOutputOpen} hasData={Boolean(groups.length || groupWorkbook?.individualProperties.length)} onClose={() => setGroupsOutputOpen(false)} onExport={() => void exportGroupsWorkbook()} onPrint={printDataWorkspace} />
      <GroupsOutputDialog open={dataOutputOpen} hasData={properties.length > 0} caption="Remaining depreciation output" title="Print or export Remaining Depreciation" description="Export every property schedule—basis left, method, and current-year deduction—to Excel, or open your browser print dialog to save this page as a PDF." onClose={() => setDataOutputOpen(false)} onExport={() => void exportDepreciationWorkbook()} onPrint={printDataWorkspace} />
      <GroupsOutputDialog open={occupancyOutputOpen} hasData={occupancy.length > 0} caption="Occupancy output" title="Print or export Occupancy" description="Export the property occupancy values to Excel, or open your browser print dialog to save this page as a PDF." onClose={() => setOccupancyOutputOpen(false)} onExport={() => void exportOccupancyWorkbook()} onPrint={printDataWorkspace} />
      <GroupsOutputDialog open={loansOutputOpen} hasData={loans.length > 0} caption="Loans output" title="Print or export Loans" description="Export the loan schedule to Excel, or open your browser print dialog to save this page as a PDF." onClose={() => setLoansOutputOpen(false)} onExport={() => void exportLoansWorkbook()} onPrint={printDataWorkspace} />
      <GroupsOutputDialog open={capitalExpensesOutputOpen} hasData={capitalExpenses.length > 0} caption="Capital Expenses output" title="Print or export Capital Expenses" description="Export the property-level Capital Expenses report to Excel, or open your browser print dialog to save this page as a PDF." onClose={() => setCapitalExpensesOutputOpen(false)} onExport={() => void exportCapitalExpensesWorkbook()} onPrint={printDataWorkspace} />
      <GroupsOutputDialog open={marketValueOutputOpen} hasData={marketValues.length > 0} caption="Market Value output" title="Print or export Market Value" description="Export the property-level Market Value report to Excel, or open your browser print dialog to save this page as a PDF." onClose={() => setMarketValueOutputOpen(false)} onExport={() => void exportMarketValueWorkbook()} onPrint={printDataWorkspace} />
      <MarketUploadChoiceDialog open={marketUploadChoiceOpen} onClose={() => setMarketUploadChoiceOpen(false)} onChoose={(kind) => { marketValueSourceRef.current = kind; setMarketUploadChoiceOpen(false); marketValueFileRef.current?.click(); }} />
      <MarketUploadChoiceDialog open={marketTemplateChoiceOpen} mode="template" onClose={() => setMarketTemplateChoiceOpen(false)} onChoose={(kind) => { setMarketTemplateChoiceOpen(false); void import('../lib/market-value-excel').then(({ downloadMarketValueTemplate }) => downloadMarketValueTemplate(kind)); }} />
      <GroupsOutputDialog open={incomeExpensesOutputOpen} hasData={incomeExpenses.length > 0} caption="Income & Expenses output" title="Print or export Income & Expenses" description="Export the property-level Income, Expenses, and NOI report to Excel, or open your browser print dialog to save this page as a PDF." onClose={() => setIncomeExpensesOutputOpen(false)} onExport={() => void exportIncomeExpensesWorkbook()} onPrint={printDataWorkspace} />
    </main>
  </div>;
}

const DATA_TABS: ReadonlyArray<{ id: Tab; number: string; label: string }> = [
  { id: 'groups', number: '1', label: 'Groups' },
  { id: 'data', number: '2', label: 'Remaining Tax Basis' },
  { id: 'occupancy', number: '3', label: 'Occupancy' },
  { id: 'loans', number: '4', label: 'Loans' },
  { id: 'capitalExpenses', number: '5', label: 'Capital Expenses' },
  { id: 'incomeExpenses', number: '6', label: 'Income & Expenses' },
  { id: 'marketValue', number: '7', label: 'Market Value' },
];

const DATA_TAB_DETAILS: Record<Tab, { title: string; step: string; source: string; guidance: string }> = {
  groups: {
    title: 'Groups, Zoning, and Next 40-Yr Certification',
    step: 'Step 1: Property Group Set Up',
    source: 'Property Groups workbook',
    guidance: 'Upload the Property Groups workbook first. It establishes the selection-unit hierarchy used by every other Data tab and by the Partition Tool.',
  },
  data: {
    title: 'Remaining Tax Basis and Depreciation',
    step: 'Step 2: Tax-Return Data Extraction',
    source: 'Form 1065 tax returns and property-level depreciation schedules',
    guidance: 'The return determines the remaining basis, recovery method, and current-year depreciation. Grouped properties roll up to one selection-unit total; expand a group to inspect its underlying schedules.',
  },
  occupancy: {
    title: 'Occupancy',
    step: 'Step 3: Rent-Roll Import',
    source: 'Property-management rent roll',
    guidance: 'Upload the rent roll for the reporting period. The Groups workbook keeps the imported property records in the same selection-unit hierarchy.',
  },
  loans: {
    title: 'Loans',
    step: 'Step 4: Debt-Schedule Import',
    source: 'Loan report or debt schedule',
    guidance: 'Upload the lender or property-management loan report. Review each property’s balance, rate, and debt-service information before assigning properties in Partition.',
  },
  capitalExpenses: {
    title: 'Capital Expenses',
    step: 'Step 5: Capital-Expense Import',
    source: 'Property-management CapEx, work-order, budget, or financial report',
    guidance: 'Upload the source report for capital expenses. The Groups workbook controls the property roll-ups, including properties without a reported CapEx item.',
  },
  incomeExpenses: {
    title: 'Income & Expenses',
    step: 'Step 6: Operating-Statement Import',
    source: 'AppFolio T12 income statement or profit-and-loss report',
    guidance: 'Upload the operating statement for the selected reporting date. The tool uses total income, total expenses, and NOI for the property and group roll-ups.',
  },
  marketValue: {
    title: 'Market Value',
    step: 'Step 7: Valuation Import And Selection',
    source: 'Appraisal, broker opinion of value, assessed value, comparable-sales, or income-model report',
    guidance: 'Upload or enter the valuation support for each property, then select the value to use. The selected values flow to the Partition Tool.',
  },
};

function DataWorkflowTabs({ activeTab, onSelect }: { activeTab: Tab; onSelect: (tab: Tab) => void }) {
  return (
    <nav className="flex flex-wrap gap-4 border-b border-border bg-bg px-7" aria-label="Data workflow">
      {DATA_TABS.map((tab) => (
        <TabButton key={tab.id} active={activeTab === tab.id} onClick={() => onSelect(tab.id)} number={tab.number} label={tab.label} />
      ))}
    </nav>
  );
}

function DataTabOverview({ activeTab }: { activeTab: Tab }) {
  const detail = DATA_TAB_DETAILS[activeTab];
  return <section className="data-tab-overview border-b border-border pb-3 mb-4"><h2 className="font-serif text-[1.55rem] font-bold">{detail.title}</h2><div className="mt-1 font-serif text-[1.25rem] font-bold text-text">{detail.step}</div><p className="mt-3 font-mono text-[.68rem] text-muted"><span className="font-bold uppercase tracking-[.07em] text-text">Source</span> · {detail.source}</p></section>;
}

function DataTabGuidance({ activeTab }: { activeTab: Tab }) {
  return <p className="mb-5 max-w-5xl text-[.78rem] text-text2">{DATA_TAB_DETAILS[activeTab].guidance}</p>;
}

function TabButton({ active, onClick, number, label }: { active: boolean; onClick: () => void; number: string; label: string }) { return <button type="button" onClick={onClick} className={`px-4 py-2.5 cursor-pointer border-b-[3px] -mb-px ${active ? 'border-a text-a' : 'border-transparent text-muted hover:text-text'}`}><span className="mr-2 font-mono text-[.58rem] uppercase tracking-[.08em]">{number}</span><span className="font-serif text-[.94rem] font-bold">{label}</span></button>; }

function SourceReports({ reports, activeTab }: { reports: StoredSource[]; activeTab: Tab }) {
  const kind = ({ groups: 'groups', data: 'tax-returns', occupancy: 'occupancy', loans: 'loans', capitalExpenses: 'capital-expenses', marketValue: 'market-value', incomeExpenses: 'income-expenses' } as const)[activeTab];
  const relevant = reports.filter((report) => report.kind === kind);
  if (!relevant.length) return null;
  return <div className="mb-4 note max-w-5xl"><span className="font-bold">Uploaded:</span>{relevant.map((report) => <span key={report.id} className="ml-2 inline-block font-mono text-[.64rem] border border-border rounded px-1.5 py-0.5 bg-surface">{report.name}</span>)}<span className="ml-2 text-muted">Retained locally in this browser until Clear All.</span></div>;
}

function GroupsTabView({ groups, groupWorkbook, sort, collapsed, onUpdate }: { groups: DealGroup[]; groupWorkbook: { name: string; individualProperties: GroupMember[] } | null; sort: { key: GroupsSortKey; asc: boolean }; collapsed: boolean; onUpdate: (id: string, patch: Partial<DealGroup>) => void }) {
  const displayUnits = sortGroupsDisplayUnits(groups, groupWorkbook?.individualProperties ?? [], sort);
  return <section>
    <h2 className="font-serif text-[1.55rem] font-bold mb-5">Groups, Zoning, and Next 40-Yr Certification</h2>
    {!groupWorkbook && <div className="card mb-5 px-6 py-12 text-center"><h3 className="font-serif text-[1.45rem] font-bold">Upload the Groups workbook</h3><p className="max-w-2xl mx-auto mt-3 text-[.9rem] leading-snug">Use the Upload Groups Excel button in the toolbar. Properties with no group remain individual selection units.</p></div>}
    <div className="flex flex-col gap-5">{displayUnits.map((unit) => unit.kind === 'group'
      ? <ImportedGroupCard key={unit.key} group={unit.group} collapsed={collapsed} onUpdate={onUpdate} />
      : <ImportedIndividualCard key={unit.key} member={unit.member} collapsed={collapsed} />,
    )}</div>
  </section>;
}

function WorkbookPropertyDetails({ member }: { member: GroupMember }) {
  return <div className="font-mono text-[.61rem] text-muted mt-0.5"><span>{[member.entity, member.city, member.state, member.units && `${member.units} units`].filter(Boolean).join(' · ')}</span>{(member.zoning || member.cert40yr) && <span className="block mt-0.5">{[member.zoning && `Zoning: ${member.zoning}`, member.cert40yr && `Next 40-year: ${member.cert40yr}`].filter(Boolean).join(' · ')}</span>}</div>;
}

function ImportedGroupCard({ group, collapsed, onUpdate }: { group: DealGroup; collapsed: boolean; onUpdate: (id: string, patch: Partial<DealGroup>) => void }) {
  return <article className="card overflow-hidden"><header className="px-4 py-3 bg-surface2 border-b border-border"><input aria-label="Group name" value={group.name} onChange={(event) => onUpdate(group.id, { name: event.target.value })} className="bg-transparent border-b border-border focus:border-ink outline-none font-serif text-[1.08rem] font-bold w-60" /><div className="caption text-[.58rem] mt-1">Combined lot / economic package · {group.members.length} properties</div></header>{!collapsed && <div className="overflow-x-auto"><table className="w-full min-w-[760px] table-fixed text-[.75rem]"><colgroup><col className="w-[56%]" /><col className="w-[9%]" /><col className="w-[12%]" /><col className="w-[23%]" /></colgroup><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="text-left px-4 py-2.5">Member Property</th><th className="text-center px-3 py-2.5">Units</th><th className="text-center px-3 py-2.5">Zoning</th><th className="text-center px-4 py-2.5">Next 40-Year Inspection</th></tr></thead><tbody>{group.members.map((member) => <tr key={member.property} className="border-b last:border-b-0 border-border"><td className="px-4 py-3"><div className="font-semibold">{member.property}</div><div className="font-mono text-[.61rem] text-muted mt-1">{[member.entity, member.city, member.state].filter(Boolean).join(' · ') || '—'}</div></td><td className="px-3 py-3 text-center font-mono">{member.units || '—'}</td><td className="px-3 py-3 text-center">{member.zoning || '—'}</td><td className="px-4 py-3 text-center">{member.cert40yr || '—'}</td></tr>)}</tbody></table></div>}</article>;
}

function ImportedIndividualCard({ member, collapsed }: { member: GroupMember; collapsed: boolean }) {
  return <article className="card overflow-hidden"><header className="px-4 py-3 bg-surface2 border-b border-border"><h3 className="font-serif text-[1.08rem] font-bold">{member.property}</h3><div className="caption text-[.58rem] mt-1">Individual selection unit · 1 property</div></header>{!collapsed && <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 px-4 py-3 text-[.75rem]"><Detail label="Zoning" value={member.zoning || '—'} /><Detail label="Next 40-year inspection" value={member.cert40yr || '—'} /><Detail label="Units" value={member.units || '—'} /></div>}</article>;
}

function LegacyImportedGroupCard({ group, properties, assignments, onUpdate, onRemove, onToggleMember }: { group: DealGroup; properties: PropertySchedule[]; assignments: Map<string, string>; onUpdate: (id: string, patch: Partial<DealGroup>) => void; onRemove: (id: string) => void; onToggleMember: (groupId: string, property: PropertySchedule) => void }) {
  const unmatched = group.members.filter((member) => !properties.some((property) => propertyMatches(member.property, property.property)));
  return <article className="card overflow-hidden"><header className="px-4 py-3 bg-surface2 border-b border-border flex justify-between gap-3"><div><div className="caption text-[.58rem]">Combined lot / economic package · {group.members.length} properties</div><input aria-label="Group name" value={group.name} onChange={(event) => onUpdate(group.id, { name: event.target.value })} className="mt-1 bg-transparent border-b border-border focus:border-ink outline-none font-serif text-[1.08rem] font-bold w-60" /></div><button type="button" onClick={() => onRemove(group.id)} className="font-mono text-[.6rem] uppercase text-muted hover:text-red cursor-pointer">Remove</button></header><div className="p-4"><div className="font-mono text-[.61rem] uppercase tracking-[.07em] text-muted mb-2">Member properties</div>{properties.length === 0 ? <div className="flex flex-col gap-2">{group.members.map((member) => <div key={member.property} className="text-[.78rem]"><div className="font-semibold">{member.property}</div><div className="font-mono text-[.61rem] text-muted">{[member.entity, member.city, member.state, member.units && `${member.units} units`].filter(Boolean).join(' · ')}</div></div>)}</div> : <div className="flex flex-col gap-2">{properties.map((property) => <label key={property.id} className="flex gap-2.5 items-start cursor-pointer"><input type="checkbox" checked={assignments.get(property.id) === group.id} onChange={() => onToggleMember(group.id, property)} className="mt-0.5 accent-[var(--a)]" /><span><span className="font-semibold text-[.78rem]">{property.property}</span><span className="block font-mono text-[.61rem] text-muted mt-0.5">{property.entity || 'Entity not detected'}</span></span></label>)}{unmatched.length > 0 && <div className="mt-2 pt-2 border-t border-border font-mono text-[.61rem] text-muted">Waiting to match from tax returns: {unmatched.map((member) => member.property).join(', ')}</div>}</div>}</div></article>;
}

function IndividualPropertiesCard({ properties }: { properties: GroupMember[] }) {
  return <section className="card overflow-hidden mt-5"><header className="px-4 py-3 bg-surface2 border-b border-border"><div className="caption text-[.58rem]">Individual selection units · {properties.length} properties</div><h3 className="font-serif text-[1.08rem] font-bold mt-1">Individual Properties</h3></header><div className="overflow-x-auto"><table className="w-full min-w-[760px] text-[.75rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="text-left px-4 py-2.5">Property</th><th className="text-left px-3 py-2.5">Owner</th><th className="text-left px-3 py-2.5">Location</th><th className="text-right px-3 py-2.5">Units</th><th className="text-left px-3 py-2.5">Zoning</th><th className="text-left px-4 py-2.5">Next 40-Year Certification</th></tr></thead><tbody>{properties.map((property) => <tr key={property.property} className="border-b last:border-b-0 border-border"><td className="px-4 py-3 font-semibold">{property.property}</td><td className="px-3 py-3">{property.entity || '—'}</td><td className="px-3 py-3">{[property.city, property.state, property.zip].filter(Boolean).join(', ') || '—'}</td><td className="px-3 py-3 text-right font-mono">{property.units || '—'}</td><td className="px-3 py-3">{property.zoning || '—'}</td><td className="px-4 py-3">{property.cert40yr || '—'}</td></tr>)}</tbody></table></div></section>;
}

function LegacyIndividualPropertiesCard({ properties }: { properties: GroupMember[] }) {
  return <section className="card overflow-hidden mt-5"><header className="px-4 py-3 bg-surface2 border-b border-border"><div className="caption text-[.58rem]">Individual selection units · {properties.length} properties</div><h3 className="font-serif text-[1.08rem] font-bold mt-1">Individual Properties</h3></header><div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-x-6 gap-y-4 p-4">{properties.map((property) => <div key={property.property} className="text-[.78rem]"><div className="font-semibold">{property.property}</div><div className="font-mono text-[.61rem] text-muted mt-0.5">{[property.entity, property.city, property.state, property.units && `${property.units} units`].filter(Boolean).join(' · ')}</div></div>)}</div></section>;
}

function GroupsOutputDialog({ open, hasData, caption = 'Groups output', title = 'Print or export Groups', description = 'Export the loaded Groups workbook to Excel, or open your browser print dialog to save this page as a PDF.', onClose, onExport, onPrint = () => window.print() }: { open: boolean; hasData: boolean; caption?: string; title?: string; description?: string; onClose: () => void; onExport: () => void; onPrint?: () => void }) {
  if (!open) return null;
  return <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-5 print:hidden" role="presentation"><section className="card w-full max-w-md p-6 shadow-xl" role="dialog" aria-modal="true" aria-labelledby="groups-output-title"><div className="flex items-start justify-between gap-4"><div><div className="caption text-[.61rem]">{caption}</div><h2 id="groups-output-title" className="font-serif text-[1.35rem] font-bold mt-1">{title}</h2></div><button type="button" className="font-mono text-muted hover:text-text cursor-pointer" onClick={onClose}>Close</button></div><p className="mt-3 text-[.8rem] text-muted">{description}</p><div className="mt-5 flex flex-wrap gap-2"><button type="button" className="tool-btn tool-btn-primary disabled:opacity-40" disabled={!hasData} onClick={onExport}>Export Excel</button><button type="button" className="tool-btn disabled:opacity-40" disabled={!hasData} onClick={() => { onClose(); window.setTimeout(onPrint, 50); }}>Print / Save PDF</button></div></section></div>;
}

function OccupancyTabView({ records, groups, expandedGroups, collapsedProperties, sort, onToggleGroup, onToggleProperty, onUpload }: { records: OccupancyRecord[]; groups: DealGroup[]; expandedGroups: Set<string>; collapsedProperties: Set<string>; sort: { key: 'name' | 'occupancy'; asc: boolean }; onToggleGroup: (id: string) => void; onToggleProperty: (property: string) => void; onUpload: () => void }) {
  const assignments = recordGroupAssignments(groups, records);
  const occupancyRate = (items: readonly OccupancyRecord[]) => { const units = items.reduce((sum, item) => sum + item.units, 0); return units ? items.reduce((sum, item) => sum + item.occupiedUnits, 0) / units : 0; };
  const compareNames = (left: string, right: string) => (sort.asc ? 1 : -1) * left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
  const compareOccupancy = (left: number, right: number) => (left - right) * (sort.asc ? 1 : -1);
  const sortedGroups = [...groups].sort((a, b) => sort.key === 'name' ? compareNames(a.name, b.name) : compareOccupancy(occupancyRate(records.filter((_record, index) => assignments.get(index) === a.id)), occupancyRate(records.filter((_record, index) => assignments.get(index) === b.id))));
  const ungrouped = records.filter((_record, index) => !assignments.has(index)).sort((a, b) => sort.key === 'name' ? compareNames(a.property, b.property) : compareOccupancy(occupancyRate([a]), occupancyRate([b])));
  return <section><div className="mb-5"><div className="caption text-[.66rem] mb-1">Step 3 · Rent-roll data</div><h2 className="font-serif text-[1.55rem] font-bold">Occupancy</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Import a rent roll to match occupancy and scheduled rent to each property. Group summaries use the Groups workbook; expand a group to see the individual properties.</p></div>{records.length === 0 ? <EmptyDataCard title="No rent roll imported" description="Upload a rent roll above. The template accepts one row per property or one row per unit." onUpload={onUpload} button="↑ Upload Rent Roll" /> : <div className="flex flex-col gap-5">{sortedGroups.map((group) => { const entries = records.filter((_record, index) => assignments.get(index) === group.id); return entries.length ? <OccupancyGroupCard key={group.id} group={group} records={entries} expanded={expandedGroups.has(group.id)} onToggle={() => onToggleGroup(group.id)} /> : null; })}{ungrouped.map((record) => <OccupancyPropertyCard key={record.property} record={record} collapsed={collapsedProperties.has(propertyKey(record.property))} onToggle={() => onToggleProperty(record.property)} />)}</div>}<GroupingNote /></section>;
}

function OccupancyGroupCard({ group, records, expanded, onToggle }: { group: DealGroup; records: OccupancyRecord[]; expanded: boolean; onToggle: () => void }) {
  const units = records.reduce((sum, record) => sum + record.units, 0); const occupied = records.reduce((sum, record) => sum + record.occupiedUnits, 0); const rent = records.reduce((sum, record) => sum + record.scheduledRent, 0);
  return <article className="card overflow-hidden border-l-[4px] border-l-a"><button type="button" className="w-full px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3 items-center text-left cursor-pointer hover:bg-bg" onClick={onToggle}><GroupHeading name={group.name} detail={`Group total · ${records.length} imported properties`} /><div className="flex gap-6 text-right"><Metric label="Occupancy" value={units ? `${Math.round((occupied / units) * 100)}%` : '—'} /><Metric label="Occupied / units" value={`${occupied} / ${units}`} /><Metric label="Scheduled rent" value={money(rent)} /><span className="font-mono text-[.62rem] text-muted self-center">{expanded ? '▴ Collapse' : '▾ Expand'}</span></div></button>{expanded && <div className="p-4 bg-bg flex flex-col gap-4">{records.map((record) => <OccupancyPropertyCard key={record.property} record={record} nested />)}</div>}</article>;
}

function OccupancyPropertyCard({ record, nested = false, collapsed = false, onToggle }: { record: OccupancyRecord; nested?: boolean; collapsed?: boolean; onToggle?: () => void }) {
  const percent = record.units ? Math.round((record.occupiedUnits / record.units) * 100) : 0;
  const detail = `Rent-roll property · Report date: ${record.asOf || 'Not reported'}`;
  return <article className={`card overflow-hidden ${nested ? 'shadow-none' : ''}`}><header className="bg-surface2 border-b border-border"><button type="button" className={`w-full px-4 py-3 flex flex-wrap justify-between gap-3 items-center text-left ${onToggle ? 'cursor-pointer hover:bg-bg' : ''}`} onClick={onToggle}><div><div className="font-serif text-[1.08rem] font-bold">{record.property}</div><div className="caption text-[.56rem] mt-1">{detail}</div></div><div className="flex gap-6 text-right items-center"><Metric label="Occupancy" value={`${percent}%`} /><Metric label="Occupied / units" value={`${record.occupiedUnits} / ${record.units}`} /><Metric label="Scheduled rent" value={money(record.scheduledRent)} />{onToggle && <span className="font-mono text-[.62rem] text-muted self-center">{collapsed ? '▾ Expand' : '▴ Collapse'}</span>}</div></button></header>{!collapsed && <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 px-4 py-3 text-[.75rem]"><Detail label="Units" value={String(record.units)} /><Detail label="Occupied units" value={String(record.occupiedUnits)} /><Detail label="Report date" value={record.asOf || 'Not reported'} /></div>}</article>;
}

type LoanProperty = { property: string; loans: LoanRecord[]; outstandingBalance: number; monthlyDebtService: number };
function emptyLoanProperty(property: string): LoanProperty { return { property, loans: [], outstandingBalance: 0, monthlyDebtService: 0 }; }
function loanProperties(records: LoanRecord[]) {
  const values = new Map<string, LoanProperty>();
  for (const record of records) { const value = values.get(record.property.toLowerCase()) ?? { property: record.property, loans: [], outstandingBalance: 0, monthlyDebtService: 0 }; const loan = { ...record, loanType: record.interestOnlyYears && record.interestOnlyYears > 0 ? 'Interest Only' : 'Principal & Interest' }; value.loans.push(loan); value.outstandingBalance += loan.outstandingBalance; value.monthlyDebtService += loan.monthlyDebtService; values.set(record.property.toLowerCase(), value); }
  return [...values.values()];
}

function LoansTabView({ records, groups, individualProperties, expandedGroups, collapsedProperties, sortAsc, onToggleGroup, onToggleProperty, onUpload }: { records: LoanRecord[]; groups: DealGroup[]; individualProperties: GroupMember[]; expandedGroups: Set<string>; collapsedProperties: Set<string>; sortAsc: boolean; onToggleGroup: (id: string) => void; onToggleProperty: (property: string) => void; onUpload: () => void }) {
  const properties = loanProperties(records);
  const compare = (left: string, right: string) => (sortAsc ? 1 : -1) * left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
  const entriesFor = (members: GroupMember[]) => members.map((member) => properties.find((property) => propertyMatches(member.property, property.property)) ?? emptyLoanProperty(member.property));
  const groupedEntries = [...groups].sort((a, b) => compare(a.name, b.name)).map((group) => ({ group, properties: entriesFor(group.members) }));
  const ungroupedImported = properties.filter((property) => !groups.some((group) => group.members.some((member) => propertyMatches(member.property, property.property))) && !individualProperties.some((member) => propertyMatches(member.property, property.property)));
  const ungroupedWithZeroBalances = [...entriesFor(individualProperties), ...ungroupedImported].sort((a, b) => compare(a.property, b.property));
  const hasProperties = groups.length > 0 || individualProperties.length > 0 || properties.length > 0;
  const loansContent = !hasProperties ? <EmptyDataCard title="No loan schedule imported" description="Upload a loan schedule above. Use the template for one loan per property row." onUpload={onUpload} button="↑ Upload Loan Schedule" /> : <div className="flex flex-col gap-5">{groupedEntries.map(({ group, properties: entries }) => <LoansGroupCard key={group.id} group={group} properties={entries} expanded={expandedGroups.has(group.id)} onToggle={() => onToggleGroup(group.id)} />)}{ungroupedWithZeroBalances.map((property) => <LoanPropertyCard key={property.property} property={property} collapsed={collapsedProperties.has(propertyKey(property.property))} onToggle={() => onToggleProperty(property.property)} />)}</div>;
  return <section><div className="mb-5"><div className="caption text-[.66rem] mb-1">Step 4 · Loan Data</div><h2 className="font-serif text-[1.55rem] font-bold">Loans</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Import the loan schedule to match outstanding debt and debt service to each property. Every property in the Groups workbook is shown, with a zero outstanding balance when it has no loan.</p></div>{loansContent}<GroupingNote /></section>;
  /*
  const assignments = recordGroupAssignments(groups, properties);
  const sortedGroups = [...groups].sort((a, b) => compare(a.name, b.name)); const ungrouped = properties.filter((_property, index) => !assignments.has(index)).sort((a, b) => compare(a.property, b.property));
  return <section><div className="mb-5"><div className="caption text-[.66rem] mb-1">Step 4 · Loan data</div><h2 className="font-serif text-[1.55rem] font-bold">Loans</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Import the loan schedule to match outstanding debt and debt service to each property. Group totals are calculated from the same Groups workbook used throughout the Data workspace.</p></div>{records.length === 0 ? <EmptyDataCard title="No loan schedule imported" description="Upload a loan schedule above. Use the template for one loan per property row." onUpload={onUpload} button="↑ Upload Loan Schedule" /> : <div className="flex flex-col gap-5">{sortedGroups.map((group) => { const entries = properties.filter((_property, index) => assignments.get(index) === group.id); return entries.length ? <LoansGroupCard key={group.id} group={group} properties={entries} expanded={expandedGroups.has(group.id)} onToggle={() => onToggleGroup(group.id)} /> : null; })}{ungrouped.map((property) => <LoanPropertyCard key={property.property} property={property} collapsed={collapsedProperties.has(propertyKey(property.property))} onToggle={() => onToggleProperty(property.property)} />)}</div>}<GroupingNote /></section>;
}

*/
}

function LoansGroupCard({ group, properties, expanded, onToggle }: { group: DealGroup; properties: LoanProperty[]; expanded: boolean; onToggle: () => void }) {
  const balance = properties.reduce((sum, property) => sum + property.outstandingBalance, 0); const service = properties.reduce((sum, property) => sum + property.monthlyDebtService, 0);
  return <article className="card overflow-hidden border-l-[4px] border-l-a"><button type="button" className="w-full px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3 items-center text-left cursor-pointer hover:bg-bg" onClick={onToggle}><GroupHeading name={group.name} detail={`Group total · ${properties.length} properties`} /><div className="flex gap-6 text-right"><Metric label="Outstanding balance" value={money(balance)} /><Metric label="Monthly debt service" value={money(service)} /><span className="font-mono text-[.62rem] text-muted self-center">{expanded ? '▴ Collapse' : '▾ Expand'}</span></div></button>{expanded && <div className="p-4 bg-bg flex flex-col gap-4">{properties.map((property) => <LoanPropertyCard key={property.property} property={property} nested />)}</div>}</article>;
}

function LoanPropertyCard({ property, nested = false, collapsed = false, onToggle }: { property: LoanProperty; nested?: boolean; collapsed?: boolean; onToggle?: () => void }) {
  const cardClass = 'card overflow-hidden' + (nested ? ' shadow-none' : '');
  const dates = [...new Set(property.loans.map((loan) => loan.reportAsOfDate).filter(Boolean))];
  const interestOnlyDates = [...new Set(property.loans.map((loan) => loan.interestOnlyUntil).filter(Boolean))];
  const displayDetail = property.loans.length === 0 ? 'No loan reported · Principal & Interest' : `${property.loans.length} ${property.loans.length === 1 ? 'loan' : 'loans'} · Report date: ${dates.join(', ') || 'Not reported'} · ${interestOnlyDates.length ? `Interest-only until: ${interestOnlyDates.join(', ')}` : 'Principal & Interest'}`;
  const emptyRow = <tr className="border-b last:border-b-0 border-border"><td className="px-4 py-2.5 font-semibold">—</td><td className="px-3 py-2.5">Principal &amp; Interest</td><td className="px-3 py-2.5 text-right font-mono font-bold text-a">{money(0)}</td><td className="px-3 py-2.5 text-right font-mono">—</td><td className="px-3 py-2.5 text-right">—</td><td className="px-3 py-2.5 text-right">—</td><td className="px-3 py-2.5 text-right">—</td><td className="px-3 py-2.5 text-right font-mono">{money(0)}</td><td className="px-4 py-2.5 text-right">—</td></tr>;
  return <article className={cardClass}><header className="bg-surface2 border-b border-border"><button type="button" onClick={onToggle} className={'w-full px-4 py-3 flex flex-wrap justify-between gap-3 items-center text-left ' + (onToggle ? 'cursor-pointer hover:bg-bg' : '')}><div><div className="font-serif text-[1.08rem] font-bold">{property.property}</div><div className="caption text-[.56rem] mt-1">{displayDetail}</div></div><div className="flex gap-6 text-right items-center"><Metric label="Outstanding Balance" value={money(property.outstandingBalance)} /><Metric label="Monthly Principal & Interest" value={money(property.monthlyDebtService)} />{onToggle && <span className="font-mono text-[.62rem] text-muted self-center">{collapsed ? '▾ Expand' : '▴ Collapse'}</span>}</div></button></header>{!collapsed && <div className="overflow-x-auto"><table className="w-full min-w-[1350px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="text-left px-4 py-2.5">Lender</th><th className="text-left px-3 py-2.5">Loan Type</th><th className="text-right px-3 py-2.5">Outstanding Balance</th><th className="text-right px-3 py-2.5">Interest Rate</th><th className="text-right px-3 py-2.5">Amortization Period</th><th className="text-right px-3 py-2.5">Interest-Only Until</th><th className="text-right px-3 py-2.5">P&amp;I Rate Change Date</th><th className="text-right px-3 py-2.5">Monthly Principal &amp; Interest</th><th className="text-right px-4 py-2.5">Maturity</th></tr></thead><tbody>{property.loans.length === 0 ? emptyRow : property.loans.map((loan, index) => <tr key={loan.lender + '-' + index} className="border-b last:border-b-0 border-border"><td className="px-4 py-2.5 font-semibold">{loan.lender || '—'}</td><td className="px-3 py-2.5">{loan.loanType || 'Principal & Interest'}</td><td className="px-3 py-2.5 text-right font-mono font-bold text-a">{money(loan.outstandingBalance)}</td><td className="px-3 py-2.5 text-right font-mono">{typeof loan.interestRate === 'number' ? loan.interestRate.toFixed(2) + '%' : '—'}</td><td className="px-3 py-2.5 text-right">{typeof loan.amortizationPeriod === 'number' ? `${loan.amortizationPeriod} yrs` : '—'}</td><td className="px-3 py-2.5 text-right">{loan.interestOnlyUntil || '—'}</td><td className="px-3 py-2.5 text-right">{loan.nextInterestRateDate || '—'}</td><td className="px-3 py-2.5 text-right font-mono">{money(loan.monthlyDebtService)}</td><td className="px-4 py-2.5 text-right">{loan.maturityDate || '—'}</td></tr>)}</tbody></table></div>}</article>;
  /*
  return <article className={cardClass}><header className="bg-surface2 border-b border-border"><button type="button" onClick={onToggle} className={'w-full px-4 py-3 flex flex-wrap justify-between gap-3 items-center text-left ' + (onToggle ? 'cursor-pointer hover:bg-bg' : '')}><div><div className="font-serif text-[1.08rem] font-bold">{property.property}</div><div className="caption text-[.56rem] mt-1">{detail}</div></div><div className="flex gap-6 text-right items-center"><Metric label="Outstanding balance" value={money(property.outstandingBalance)} /><Metric label="Monthly debt service" value={money(property.monthlyDebtService)} />{onToggle && <span className="font-mono text-[.62rem] text-muted self-center">{collapsed ? '▾ Expand' : '▴ Collapse'}</span>}</div></button></header>{!collapsed && <div className="overflow-x-auto"><table className="w-full min-w-[860px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="text-left px-4 py-2.5">Lender</th><th className="text-left px-3 py-2.5">Loan type</th><th className="text-right px-3 py-2.5">Interest rate</th><th className="text-right px-3 py-2.5">Outstanding balance</th><th className="text-right px-3 py-2.5">Monthly P&I</th><th className="text-right px-3 py-2.5">Next rate date</th><th className="text-right px-4 py-2.5">Maturity</th></tr></thead><tbody>{property.loans.map((loan, index) => <tr key={loan.lender + '-' + index} className="border-b last:border-b-0 border-border"><td className="px-4 py-2.5 font-semibold">{loan.lender || '—'}</td><td className="px-3 py-2.5">{loan.loanType || '—'}</td><td className="px-3 py-2.5 text-right font-mono">{typeof loan.interestRate === 'number' ? loan.interestRate.toFixed(2) + '%' : '—'}</td><td className="px-3 py-2.5 text-right font-mono font-bold text-a">{money(loan.outstandingBalance)}</td><td className="px-3 py-2.5 text-right font-mono">{money(loan.monthlyDebtService)}</td><td className="px-3 py-2.5 text-right">{loan.nextInterestRateDate || '—'}</td><td className="px-4 py-2.5 text-right">{loan.maturityDate || '—'}</td></tr>)}</tbody></table></div>}</article>;
}

*/
}

type CapexProperty = { property: string; records: CapitalExpenseRecord[]; approximateCost: number };
function capexProperties(records: CapitalExpenseRecord[]) { const values = new Map<string, CapexProperty>(); for (const record of records) { const item = values.get(propertyKey(record.property)) ?? { property: record.property, records: [], approximateCost: 0 }; item.records.push(record); item.approximateCost += record.approximateCost; values.set(propertyKey(record.property), item); } return [...values.values()]; }
function CapitalExpensesTabView({ records, groups, expandedGroups, collapsedProperties, sortAsc, onToggleGroup, onToggleProperty, onUpload }: { records: CapitalExpenseRecord[]; groups: DealGroup[]; expandedGroups: Set<string>; collapsedProperties: Set<string>; sortAsc: boolean; onToggleGroup: (id: string) => void; onToggleProperty: (property: string) => void; onUpload: () => void }) {
  const properties = capexProperties(records);
  const compare = (left: string, right: string) => (sortAsc ? 1 : -1) * left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
  const grouped = [...groups].sort((a, b) => compare(a.name, b.name)).map((group) => ({ group, properties: properties.filter((property) => group.members.some((member) => propertyMatches(member.property, property.property))) }));
  const ungrouped = properties.filter((property) => !groups.some((group) => group.members.some((member) => propertyMatches(member.property, property.property)))).sort((a, b) => compare(a.property, b.property));
  return <section><div className="mb-5"><div className="caption text-[.66rem] mb-1">Step 5 · Property-management report</div><h2 className="font-serif text-[1.55rem] font-bold">Capital Expenses</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Upload the native CapEx, work-order, budget, or property-financial report. The Groups workbook remains the hierarchy, including properties with no CapEx item in this report.</p></div>{records.length === 0 ? <EmptyDataCard title="No Capital Expenses report imported" description="Upload the source property-management report. A manual template is available only if a report export is unavailable." onUpload={onUpload} button="↑ Upload CapEx Report" /> : <div className="flex flex-col gap-5">{grouped.map(({ group, properties: entries }) => <CapitalExpensesGroupCard key={group.id} group={group} properties={entries} expanded={expandedGroups.has(group.id)} onToggle={() => onToggleGroup(group.id)} />)}{ungrouped.map((property) => <CapitalExpensesPropertyCard key={property.property} property={property} collapsed={collapsedProperties.has(propertyKey(property.property))} onToggle={() => onToggleProperty(property.property)} />)}</div>}<GroupingNote /></section>;
}

function MarketUploadChoiceDialog({ open, mode = 'upload', onClose, onChoose }: { open: boolean; mode?: 'upload' | 'template'; onClose: () => void; onChoose: (kind: 'bov' | 'city-appraised' | 'comps') => void }) { if (!open) return null; const template = mode === 'template'; return <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-5"><section className="card w-full max-w-md p-6 shadow-xl" role="dialog" aria-modal="true"><div className="flex justify-between gap-4"><div><div className="caption text-[.61rem]">Market Value {template ? 'manual template' : 'upload'}</div><h2 className="font-serif text-[1.35rem] font-bold mt-1">Select {template ? 'template' : 'report'} type</h2></div><button type="button" className="font-mono text-muted" onClick={onClose}>Close</button></div><p className="mt-3 text-[.8rem] text-muted">{template ? 'Choose the valuation section to download its Excel template.' : 'Choose the report type before selecting its Excel table. Re-uploading the same type asks before replacing its earlier values.'}</p><div className="mt-5 flex flex-wrap gap-2"><button type="button" className="tool-btn tool-btn-primary" onClick={() => onChoose('bov')}>Broker&apos;s Opinion of Value</button><button type="button" className="tool-btn" onClick={() => onChoose('city-appraised')}>City Assessed Value</button><button type="button" className="tool-btn" onClick={() => onChoose('comps')}>Comparable Sales</button></div></section></div>; }

function CapitalExpensesGroupCard({ group, properties, expanded, onToggle }: { group: DealGroup; properties: CapexProperty[]; expanded: boolean; onToggle: () => void }) {
  const total = properties.reduce((sum, property) => sum + property.approximateCost, 0);
  const unmatchedMembers = group.members.filter((member) => !properties.some((property) => propertyMatches(member.property, property.property)));
  return <article className="card overflow-hidden border-l-[4px] border-l-a"><button type="button" onClick={onToggle} className="w-full px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3 items-center text-left cursor-pointer hover:bg-bg"><GroupHeading name={group.name} detail={`Group total · ${group.members.length} properties`} /><div className="flex gap-6 text-right"><Metric label="Approximate cost" value={money(total)} /><span className="font-mono text-[.62rem] text-muted self-center">{expanded ? '▴ Collapse' : '▾ Expand'}</span></div></button>{expanded && <div className="p-4 bg-bg flex flex-col gap-4">{properties.map((property) => <CapitalExpensesPropertyCard key={property.property} property={property} displayName={group.members.find((member) => propertyMatches(member.property, property.property))?.property} nested />)}{unmatchedMembers.map((member) => <MissingCapitalExpensesPropertyCard key={member.property} member={member} />)}</div>}</article>;
}
function CapitalExpensesPropertyCard({ property, displayName = property.property, nested = false, collapsed = false, onToggle }: { property: CapexProperty; displayName?: string; nested?: boolean; collapsed?: boolean; onToggle?: () => void }) {
  const cardClass = 'card overflow-hidden' + (nested ? ' shadow-none' : '');
  const dates = [...new Set(property.records.map((record) => record.asOf).filter(Boolean))];
  const detail = property.records.length + ' Capital Expenses item' + (property.records.length === 1 ? '' : 's') + ' · Report date: ' + (dates.join(', ') || 'Not reported') + (displayName !== property.property ? ' · AppFolio: ' + property.property : '');
  return <article className={cardClass}><header className="bg-surface2 border-b border-border"><button type="button" onClick={onToggle} className={'w-full px-4 py-3 flex flex-wrap justify-between gap-3 items-center text-left ' + (onToggle ? 'cursor-pointer hover:bg-bg' : '')}><div><div className="font-serif text-[1.08rem] font-bold">{displayName}</div><div className="caption text-[.56rem] mt-1">{detail}</div></div><div className="flex gap-6 text-right items-center"><Metric label="Approximate cost" value={money(property.approximateCost)} />{onToggle && <span className="font-mono text-[.62rem] text-muted self-center">{collapsed ? '▾ Expand' : '▴ Collapse'}</span>}</div></button></header>{!collapsed && <div className="overflow-x-auto"><table className="w-full min-w-[680px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="text-left px-4 py-2.5">Need / Description</th><th className="text-left px-3 py-2.5">Category</th><th className="text-left px-3 py-2.5">Status</th><th className="text-right px-3 py-2.5">Approx. cost</th><th className="text-right px-4 py-2.5">As of / source</th></tr></thead><tbody>{property.records.map((record, index) => <tr key={record.need + '-' + index} className="border-b last:border-b-0 border-border"><td className="px-4 py-2.5 font-semibold">{record.need || '—'}</td><td className="px-3 py-2.5">{record.category || '—'}</td><td className="px-3 py-2.5">{record.status || '—'}</td><td className="px-3 py-2.5 text-right font-mono font-bold text-a">{money(record.approximateCost)}</td><td className="px-4 py-2.5 text-right text-muted">{[record.asOf, record.source].filter(Boolean).join(' · ') || '—'}</td></tr>)}</tbody></table></div>}</article>;
}
function MissingCapitalExpensesPropertyCard({ member }: { member: GroupMember }) { return <article className="card border border-dashed border-border bg-surface px-4 py-3"><div className="font-serif text-[1.08rem] font-bold">{member.property}</div><WorkbookPropertyDetails member={member} /><div className="mt-2 font-mono text-[.61rem] text-muted">No Capital Expenses item was found for this grouped property in the uploaded report.</div></article>; }

function LegacyMarketValueTabView({ records, groups, expandedGroups, sortAsc, onToggleGroup, onUpload }: { records: MarketValueRecord[]; groups: DealGroup[]; expandedGroups: Set<string>; sortAsc: boolean; onToggleGroup: (id: string) => void; onUpload: () => void }) { const assignments = recordGroupAssignments(groups, records); const compare = (left: string, right: string) => (sortAsc ? 1 : -1) * left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' }); const ungrouped = records.filter((_r, index) => !assignments.has(index)).sort((a, b) => compare(a.property, b.property)); return <section><div className="mb-5"><div className="caption text-[.66rem] mb-1">Step 7 · Valuation report</div><h2 className="font-serif text-[1.55rem] font-bold">Market Value</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Upload the valuation, appraisal, listing, or property-financial report. Group totals equal the market values of the properties in that group.</p></div>{records.length === 0 ? <EmptyDataCard title="No Market Value report imported" description="Upload the source valuation report." onUpload={onUpload} button="↑ Upload Market Value Report" /> : <div className="flex flex-col gap-5">{ungrouped.map((record) => <MarketValuePropertyCard key={record.property} record={record} />)}</div>}<GroupingNote /></section>; }

const MARKET_SOURCE_LABEL: Record<MarketValueSource, string> = { bov: "Broker's Opinion of Value", appraisal: 'Appraisal', 'income-model': 'Income Model', 'city-appraised': 'City Assessed Value', 'construction-land': 'Construction / Land Value Model', comps: 'Comparable Sales', legacy: 'Market Value' };

function MarketValueLayoutMockup() {
  const [selectedId, setSelectedId] = useState('appraisal');
  const [applied, setApplied] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [capRate, setCapRate] = useState('6.00');
  const [manualDraft, setManualDraft] = useState({ provider: '', asOf: '', reference: '', amount: '' });
  const candidates = [
    { id: 'bov', method: "Broker's Opinion of Value", provider: 'CBRE', asOf: 'Jul 18, 2026', reference: 'Opinion letter · CBRE Miami Multifamily', amount: 4_250_000 },
    { id: 'city', method: 'City Assessed Value', provider: 'Miami-Dade County / AppFolio', asOf: 'Jan 1, 2026', reference: 'AppFolio city-assessment export', amount: 3_420_000 },
    { id: 'comps', method: 'Comparable Sales', provider: 'Market comparables', asOf: 'Jul 30, 2026', reference: 'Comparable-sales schedule', amount: 4_060_000 },
    { id: 'appraisal', method: 'Appraisal', provider: 'Colliers Valuation & Advisory', asOf: 'May 31, 2026', reference: 'Appraisal report · MAI signed', amount: 4_150_000 },
    { id: 'income', method: 'Income Model', provider: 'Partition Tool', asOf: 'Aug 12, 2026', reference: '6.00% cap rate × $321,507 NOI', amount: 5_358_450 },
    { id: 'land', method: 'Construction / Land Value Model', provider: 'Land comparables', asOf: 'Jun 30, 2026', reference: '$184 / land SF × 20,000 SF', amount: 3_680_000 },
  ];
  const amountFor = (candidate: typeof candidates[number]) => candidate.id === 'income' ? 321_507 / (Number(capRate) / 100 || 1) : candidate.amount;
  const selected = candidates.find((candidate) => candidate.id === selectedId) ?? candidates[0]!;
  const openEditor = (candidate: typeof candidates[number]) => { setApplied(false); setEditingId(candidate.id); if (candidate.id !== 'income') setManualDraft({ provider: candidate.provider, asOf: '2026-05-31', reference: candidate.reference, amount: String(candidate.amount) }); };
  return <section>
    <div className="mb-5"><div className="caption text-[.66rem] mb-1">Design mockup · sample data only</div><h2 className="font-serif text-[1.55rem] font-bold">Market Value</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Each property will use this same valuation-card layout. No uploaded or saved data is changed in this preview.</p></div>
    <article className="card overflow-hidden border-l-[4px] border-l-a">
      {/*
      <header className="px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-4 items-start"><div><div className="caption text-[.6rem] text-a">Design mockup · sample data only</div><div className="font-serif text-[1.15rem] font-bold mt-1">600 SW 9 Ave</div><div className="caption text-[.58rem] mt-1">Multiple market-value opinions for one property</div></div><div className="text-right"><div className="caption text-[.56rem]">Selected for Partition</div><div className="font-mono font-bold text-a text-[1.05rem] mt-1">{money(selected.amount)}</div><div className="font-mono text-[.56rem] text-muted mt-1">{selected.method} · {selected.asOf}</div><button type="button" className="tool-btn tool-btn-primary text-[.6rem] mt-2" onClick={() => setApplied(true)}>Use selected value in Partition</button>{applied && <div className="font-mono text-[.58rem] text-a mt-1">Mockup only — selection confirmed.</div>}</div></header>
      <div className="overflow-x-auto"><table className="w-full min-w-[1060px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="w-16 px-3 py-2.5 text-left">Edit</th><th className="px-3 py-2.5 text-left">Valuation method</th><th className="px-3 py-2.5 text-left">Prepared by</th><th className="px-3 py-2.5 text-left">As of</th><th className="px-3 py-2.5 text-left">Reference / calculation</th><th className="px-4 py-2.5 text-right">Market Value</th><th className="w-14 px-4 py-2.5 text-center">Use</th></tr></thead><tbody>{candidates.map((candidate) => { const isSelected = candidate.id === selectedId; const editable = candidate.id === 'appraisal' || candidate.id === 'income' || candidate.id === 'land'; const isEditing = editingId === candidate.id; const reference = candidate.id === 'income' ? `${capRate}% cap rate × $321,507 NOI` : candidate.reference; return <tbody key={candidate.id}><tr className={`border-b border-border ${isSelected ? 'bg-a/10' : ''}`}><td className="px-3 py-3">{editable ? <button type="button" className="font-mono text-[.6rem] text-a hover:underline" onClick={() => isEditing ? setEditingId(null) : openEditor(candidate)}>{isEditing ? 'Close' : 'Edit'}</button> : <span className="text-muted">—</span>}</td><td className="px-3 py-3 font-semibold">{candidate.method}</td><td className="px-3 py-3">{candidate.provider}</td><td className="px-3 py-3 font-mono">{candidate.asOf}</td><td className="px-3 py-3 text-muted">{candidate.id === 'income' && isEditing ? <label className="flex items-center gap-1.5">Cap rate <input aria-label="Income Model cap rate" value={capRate} onChange={(event) => setCapRate(event.target.value)} inputMode="decimal" className="w-16 border border-border rounded bg-surface px-1.5 py-0.5 text-right font-mono text-[.7rem]" />% × $321,507 NOI</label> : reference}</td><td className="px-4 py-3 text-right font-mono font-bold text-a">{money(amountFor(candidate))}</td><td className="px-4 py-3 text-center"><input type="radio" name="market-value-layout-mockup" checked={isSelected} onChange={() => { setSelectedId(candidate.id); setApplied(false); }} className="accent-[var(--a)] cursor-pointer" aria-label={`Use ${candidate.method}`} /></td></tr>{isEditing && candidate.id !== 'income' && <tr className="border-b border-border bg-bg"><td colSpan={7} className="px-4 py-4"><div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3 items-end"><div className="xl:col-span-5 caption text-[.6rem]">Manual entry · {candidate.method}</div><label className="text-[.72rem]">Prepared by<input value={manualDraft.provider} onChange={(event) => setManualDraft((current) => ({ ...current, provider: event.target.value }))} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label><label className="text-[.72rem]">As of<input type="date" value={manualDraft.asOf} onChange={(event) => setManualDraft((current) => ({ ...current, asOf: event.target.value }))} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label><label className="text-[.72rem] xl:col-span-2">Reference / calculation<input value={manualDraft.reference} onChange={(event) => setManualDraft((current) => ({ ...current, reference: event.target.value }))} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label><label className="text-[.72rem]">Market Value<input value={manualDraft.amount} onChange={(event) => setManualDraft((current) => ({ ...current, amount: event.target.value }))} inputMode="decimal" className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label><div className="flex gap-2"><button type="button" className="tool-btn tool-btn-primary text-[.61rem]" onClick={() => setEditingId(null)}>Save mock entry</button><button type="button" className="tool-btn text-[.61rem]" onClick={() => setEditingId(null)}>Cancel</button></div></div></td></tr>}</tbody>; })}</table></div>
      */}
      <header className="px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-4 items-start"><div><div className="caption text-[.6rem] text-a">Design mockup · sample data only</div><div className="font-serif text-[1.15rem] font-bold mt-1">600 SW 9 Ave</div><div className="caption text-[.58rem] mt-1">Multiple market-value opinions for one property</div></div><div className="text-right"><div className="caption text-[.56rem]">Selected for Partition</div><div className="font-mono font-bold text-a text-[1.05rem] mt-1">{money(amountFor(selected))}</div><div className="font-mono text-[.56rem] text-muted mt-1">{selected.method} · {selected.asOf}</div><button type="button" className="tool-btn tool-btn-primary text-[.6rem] mt-2" onClick={() => setApplied(true)}>Use selected value in Partition</button>{applied && <div className="font-mono text-[.58rem] text-a mt-1">Mockup only — selection confirmed.</div>}</div></header>
      <div className="overflow-x-auto"><table className="w-full min-w-[1060px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="w-16 px-3 py-2.5 text-left">Edit</th><th className="px-3 py-2.5 text-left">Valuation method</th><th className="px-3 py-2.5 text-left">Prepared by</th><th className="px-3 py-2.5 text-left">As of</th><th className="px-3 py-2.5 text-left">Reference / calculation</th><th className="px-4 py-2.5 text-right">Market Value</th><th className="w-14 px-4 py-2.5 text-center">Use</th></tr></thead><tbody>{candidates.map((candidate) => { const selectedRow = candidate.id === selectedId; const editable = candidate.id === 'appraisal' || candidate.id === 'income' || candidate.id === 'land'; const editing = candidate.id === editingId; const manual = candidate.id === 'appraisal' || candidate.id === 'land'; return <tr key={candidate.id} className={`border-b last:border-b-0 border-border ${selectedRow ? 'bg-a/10' : ''}`}><td className="px-3 py-3">{editable ? <button type="button" className="font-mono text-[.6rem] text-a hover:underline" onClick={() => editing ? setEditingId(null) : openEditor(candidate)}>{editing ? 'Done' : 'Edit'}</button> : <span className="text-muted">—</span>}</td><td className="px-3 py-3 font-semibold">{candidate.method}</td><td className="px-3 py-3">{manual && editing ? <input aria-label={`${candidate.method} prepared by`} value={manualDraft.provider} onChange={(event) => setManualDraft((current) => ({ ...current, provider: event.target.value }))} className="w-full border border-border rounded bg-surface px-2 py-1" /> : candidate.provider}</td><td className="px-3 py-3 font-mono">{manual && editing ? <input aria-label={`${candidate.method} as of`} type="date" value={manualDraft.asOf} onChange={(event) => setManualDraft((current) => ({ ...current, asOf: event.target.value }))} className="w-full border border-border rounded bg-surface px-2 py-1" /> : candidate.asOf}</td><td className="px-3 py-3 text-muted">{candidate.id === 'income' && editing ? <label className="flex items-center gap-1.5">Cap rate <input aria-label="Income Model cap rate" value={capRate} onChange={(event) => setCapRate(event.target.value)} inputMode="decimal" className="w-16 border border-border rounded bg-surface px-1.5 py-0.5 text-right font-mono text-[.7rem]" />% × $321,507 NOI</label> : manual && editing ? <input aria-label={`${candidate.method} reference`} value={manualDraft.reference} onChange={(event) => setManualDraft((current) => ({ ...current, reference: event.target.value }))} className="w-full border border-border rounded bg-surface px-2 py-1" /> : candidate.id === 'income' ? `${capRate}% cap rate × $321,507 NOI` : candidate.reference}</td><td className="px-4 py-3 text-right font-mono font-bold text-a">{manual && editing ? <input aria-label={`${candidate.method} market value`} value={manualDraft.amount} onChange={(event) => setManualDraft((current) => ({ ...current, amount: event.target.value }))} inputMode="decimal" className="w-28 border border-border rounded bg-surface px-2 py-1 text-right" /> : money(amountFor(candidate))}</td><td className="px-4 py-3 text-center"><input type="radio" name="market-value-layout-mockup" checked={selectedRow} onChange={() => { setSelectedId(candidate.id); setApplied(false); }} className="accent-[var(--a)] cursor-pointer" aria-label={`Use ${candidate.method}`} /></td></tr>; })}</tbody></table></div>
      <footer className="px-4 py-3 bg-bg border-t border-border"><p className="text-[.72rem] text-muted">The selected row becomes this property&apos;s Market Value in the Partition Tool, with its provider and date retained as traceability.</p></footer>
    </article>
  </section>;
}

const MARKET_VALUE_ROW_ORDER: Array<Exclude<MarketValueSource, 'legacy'>> = ['bov', 'city-appraised', 'comps', 'appraisal', 'income-model', 'construction-land'];

function MarketValueWorkspace({ records, incomeRecords, groups, individualProperties, importReport, expandedGroups, sort, onToggleGroup, onUpload: _onUpload, onAdd, onSelect, onRemove: _onRemove }: { records: MarketValueRecord[]; incomeRecords: IncomeExpenseRecord[]; groups: DealGroup[]; individualProperties: GroupMember[]; importReport: MarketValueImportReport | null; expandedGroups: Set<string>; sort: { key: 'name' | 'marketValue'; asc: boolean }; onToggleGroup: (id: string) => void; onUpload: (kind: MarketValueSource) => void; onAdd: (record: MarketValueRecord) => void; onSelect: (record: MarketValueRecord) => void; onRemove: (id: string) => void }) {
  const propertyNames = [...groups.flatMap((group) => group.members.map((member) => member.property)), ...individualProperties.map((member) => member.property)]
    .reduce<string[]>((names, name) => names.some((existing) => propertyMatches(existing, name)) ? names : [...names, name], [])
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  const recordsFor = (property: string) => records.filter((record) => propertyMatches(record.property, property));
  const noiFor = (property: string) => incomeRecords.find((record) => propertyMatches(record.property, property))?.noi;
  const unitsFor = (property: string) => [...groups.flatMap((group) => group.members), ...individualProperties].find((member) => propertyMatches(member.property, property))?.units ?? '';
  const selectedValueFor = (property: string) => { const propertyRecords = recordsFor(property); return (propertyRecords.find((record) => record.selected) ?? propertyRecords[0])?.marketValue ?? 0; };
  const compareNames = (left: string, right: string) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
  const compareProperties = (left: string, right: string) => sort.key === 'marketValue'
    ? (sort.asc ? 1 : -1) * (selectedValueFor(left) - selectedValueFor(right)) || compareNames(left, right)
    : (sort.asc ? 1 : -1) * compareNames(left, right);
  const groupTotal = (group: DealGroup) => group.members.reduce((sum, member) => sum + selectedValueFor(member.property), 0);
  const sortedGroups = [...groups].sort((left, right) => sort.key === 'marketValue'
    ? (sort.asc ? 1 : -1) * (groupTotal(left) - groupTotal(right)) || compareNames(left.name, right.name)
    : (sort.asc ? 1 : -1) * compareNames(left.name, right.name));
  const ungroupedProperties = propertyNames.filter((property) => !groups.some((group) => group.members.some((member) => propertyMatches(member.property, property)))).sort(compareProperties);

  return <section>
    {importReport && <MarketValueImportErrorReport key={`${importReport.fileName}:${importReport.omitted.length}:${importReport.missingGroupProperties.length}`} report={importReport} />}
    <div className="mb-5"><div className="caption text-[.66rem] mb-1">Step 7 · Valuation report</div><h2 className="font-serif text-[1.55rem] font-bold">Market Value</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Upload Broker&apos;s Opinion of Value, City Assessed Value, or Comparable Sales reports from the toolbar. Appraisal, Income Model, and Construction / Land Value Model can be entered or edited within each property card.</p></div>
    <div className="note mb-5">Re-uploading a report type asks before it replaces that same type. All other valuation sources remain available until replaced or cleared.</div>
    <div className="flex flex-col gap-5">{sortedGroups.map((group) => <MarketValueSelectionGroupCard key={group.id} group={group} expanded={expandedGroups.has(group.id)} total={groupTotal(group)} onToggle={() => onToggleGroup(group.id)}>{[...group.members].sort((left, right) => compareProperties(left.property, right.property)).map((member) => <MarketValueProgrammedPropertyCard key={propertyKey(member.property)} property={member.property} units={member.units} records={recordsFor(member.property)} noi={noiFor(member.property)} onAdd={onAdd} onSelect={onSelect} />)}</MarketValueSelectionGroupCard>)}{ungroupedProperties.map((property) => <MarketValueSelectionPropertyCard key={propertyKey(property)} property={property} total={selectedValueFor(property)} expanded={expandedGroups.has(marketValuePropertyExpansionId(property))} onToggle={() => onToggleGroup(marketValuePropertyExpansionId(property))}><MarketValueProgrammedPropertyCard property={property} units={unitsFor(property)} records={recordsFor(property)} noi={noiFor(property)} onAdd={onAdd} onSelect={onSelect} /></MarketValueSelectionPropertyCard>)}</div>
    {!propertyNames.length && <div className="note">Set up deal groups or upload a Market Value report to begin.</div>}
    <GroupingNote />
  </section>;
}

function MarketValueImportErrorReport({ report }: { report: MarketValueImportReport }) {
  const [open, setOpen] = useState(() => report.omitted.length > 0 || report.missingGroupProperties.length > 0);
  const hideUploadOmissions = report.sourceKind === 'city-appraised';
  const hasUploadOmissions = report.omitted.length > 0;
  const hasMissingGroups = report.missingGroupProperties.length > 0;
  const summary = hideUploadOmissions
    ? `${report.missingGroupProperties.length} Groups propert${report.missingGroupProperties.length === 1 ? 'y' : 'ies'} had no matching upload row.`
    : `${report.omitted.length} upload row${report.omitted.length === 1 ? '' : 's'} excluded; ${report.missingGroupProperties.length} Groups propert${report.missingGroupProperties.length === 1 ? 'y' : 'ies'} had no matching upload row.`;
  return <section className="mb-5 border border-red bg-red/5 px-4 py-3" role="alert"><div className="flex flex-wrap items-center justify-between gap-3"><div><div className="font-mono text-[.64rem] font-bold uppercase tracking-[.07em] text-red">Market Value reconciliation report</div><p className="mt-1 text-[.76rem]"><strong>{report.fileName}</strong> — {summary}</p></div><button type="button" className="tool-btn text-[.61rem]" onClick={() => setOpen((current) => !current)} aria-expanded={open}>{open ? 'Hide report' : 'Open report'}</button></div>{open && <div className={`mt-3 grid grid-cols-1 ${hideUploadOmissions ? '' : 'lg:grid-cols-2'} gap-4 text-[.72rem]`}>{!hideUploadOmissions && <div><div className="font-semibold">In upload, not in Groups {hasUploadOmissions ? `(${report.omitted.length})` : '(0)'}</div><p className="mt-1 text-muted">These rows were not imported.</p>{hasUploadOmissions ? <ul className="mt-2 list-disc pl-5">{report.omitted.map((record, index) => <li key={`${record.source}-${record.property}-${index}`}><strong>{record.property}</strong>{record.source ? ` — ${record.source}` : ''}</li>)}</ul> : <p className="mt-2 text-muted">Every uploaded property matched the Groups workbook.</p>}</div>}<div><div className="font-semibold">In Groups, not in upload {hasMissingGroups ? `(${report.missingGroupProperties.length})` : '(0)'}</div><p className="mt-1 text-muted">No valuation row was found for these Groups properties.</p>{hasMissingGroups ? <ul className="mt-2 list-disc pl-5">{report.missingGroupProperties.map((property) => <li key={property}><strong>{property}</strong></li>)}</ul> : <p className="mt-2 text-muted">Every Groups property had an uploaded valuation row.</p>}</div></div>}</section>;
}

function TaxReturnImportErrorReport({ report }: { report: TaxReturnImportReport }) {
  const [open, setOpen] = useState(true);
  const basisDifference = report.importedTotals.basis - report.partitionTotals.basis;
  const depreciationDifference = report.importedTotals.depreciation - report.partitionTotals.depreciation;
  const fileLabel = report.sourceFiles.length ? report.sourceFiles.join(', ') : 'Current tax-return schedules';
  return <section className="mb-5 border border-red bg-red/5 px-4 py-3" role="alert"><div className="flex flex-wrap items-center justify-between gap-3"><div><div className="font-mono text-[.64rem] font-bold uppercase tracking-[.07em] text-red">Tax-return reconciliation report</div><p className="mt-1 text-[.76rem]"><strong>{fileLabel}</strong> â€” the imported totals do not match the values sent to Partition.</p></div><button type="button" className="tool-btn text-[.61rem]" onClick={() => setOpen((current) => !current)} aria-expanded={open}>{open ? 'Hide report' : 'Open report'}</button></div>{open && <div className="mt-3 grid grid-cols-1 lg:grid-cols-2 gap-4 text-[.72rem]"><div><div className="font-semibold">Totals</div><div className="mt-2 grid grid-cols-3 gap-x-3 gap-y-1 font-mono text-[.67rem]"><span className="text-muted">&nbsp;</span><span className="text-right text-muted">Imported</span><span className="text-right text-muted">Sent to Partition</span><span>Remaining basis</span><span className="text-right">{money(report.importedTotals.basis)}</span><span className="text-right">{money(report.partitionTotals.basis)}</span><span>Depreciation</span><span className="text-right">{money(report.importedTotals.depreciation)}</span><span className="text-right">{money(report.partitionTotals.depreciation)}</span></div><p className="mt-2 text-muted">Difference: {money(basisDifference)} remaining basis and {money(depreciationDifference)} depreciation.</p></div><div><div className="font-semibold">Imported schedules not sent to Partition ({report.excludedSchedules.length})</div><p className="mt-1 text-muted">These schedules did not match a property in the Groups workbook, so their values were excluded.</p>{report.excludedSchedules.length > 0 && <ul className="mt-2 list-disc pl-5">{report.excludedSchedules.map((property) => { const value = totals([property]); return <li key={property.id}><strong>{property.property}</strong> â€” {money(value.basis)} basis; {money(value.depreciation)} depreciation</li>; })}</ul>}{report.missingGroupProperties.length > 0 && <><div className="mt-3 font-semibold">Groups properties without a tax-return schedule ({report.missingGroupProperties.length})</div><ul className="mt-2 list-disc pl-5">{report.missingGroupProperties.map((property) => <li key={property}><strong>{property}</strong></li>)}</ul></>}</div></div>}</section>;
}

function MarketValueProgrammedPropertyCard({ property, units, records, noi, onAdd, onSelect }: { property: string; units: string; records: MarketValueRecord[]; noi?: number; onAdd: (record: MarketValueRecord) => void; onSelect: (record: MarketValueRecord) => void }) {
  const [editing, setEditing] = useState<MarketValueSource | null>(null);
  const [provider, setProvider] = useState('');
  const [asOf, setAsOf] = useState('');
  const [reference, setReference] = useState('');
  const [amount, setAmount] = useState('');
  const [capRate, setCapRate] = useState('5.00');
  const [applied, setApplied] = useState(false);
  const unitCount = Number(units.replace(/[^0-9.]/g, '')) || 0;
  const recordFor = (kind: MarketValueSource) => records.find((record) => (record.sourceKind ?? 'legacy') === kind) ?? (kind === 'bov' ? records.find((record) => (record.sourceKind ?? 'legacy') === 'legacy') : undefined);
  const selected = records.find((record) => record.selected) ?? records[0];
  const openEditor = (kind: 'comps' | 'appraisal' | 'income-model' | 'construction-land') => {
    const record = recordFor(kind);
    setApplied(false); setEditing(kind); setProvider(record?.provider ?? (kind === 'income-model' ? 'Partition Tool' : '')); setAsOf(record?.asOf ?? new Date().toISOString().slice(0, 10)); setReference(record?.source ?? ''); setAmount(record?.marketValue ? String(record.marketValue) : ''); setCapRate(record?.capRate ? String(record.capRate) : '5.00');
  };
  const saveEditor = (kind: 'comps' | 'appraisal' | 'income-model' | 'construction-land') => {
    const rate = Number(capRate);
    const marketValue = kind === 'income-model' ? (noi && rate > 0 ? noi / (rate / 100) : 0) : Number(amount.replace(/[^0-9.]/g, ''));
    if (!marketValue) return;
    onAdd({ property, marketValue, asOf: asOf || new Date().toISOString().slice(0, 10), valueType: MARKET_SOURCE_LABEL[kind], provider: kind === 'income-model' ? 'Partition Tool' : provider || 'Manual entry', source: kind === 'income-model' ? `${rate.toFixed(2)}% cap rate × ${money(noi ?? 0)} NOI` : reference || 'Manual entry', sourceKind: kind, capRate: kind === 'income-model' ? rate : undefined });
    setEditing(null);
  };
  const selectValue = (kind: MarketValueSource, record: MarketValueRecord | undefined, defaultIncomeModelValue: number | undefined) => {
    if (record) {
      onSelect(record);
      setApplied(false);
      return;
    }
    if (kind !== 'income-model' || !defaultIncomeModelValue || noi === undefined) return;
    onAdd({
      property,
      marketValue: defaultIncomeModelValue,
      asOf: new Date().toISOString().slice(0, 10),
      valueType: MARKET_SOURCE_LABEL['income-model'],
      provider: 'Partition Tool',
      source: `5.00% cap rate × ${money(noi)} NOI`,
      sourceKind: 'income-model',
      capRate: 5,
      selected: true,
    });
    setApplied(false);
  };
  return <article className="card overflow-hidden border-l-[4px] border-l-a">
    <header className="px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-4 items-start"><div><div className="font-serif text-[1.15rem] font-bold">{property}</div><div className="caption text-[.58rem] mt-1">Multiple market-value opinions for one property</div></div><div className="text-right"><div className="caption text-[.56rem]">Selected for Partition</div><div className="font-mono font-bold text-a text-[1.05rem] mt-1">{money(selected?.marketValue ?? 0)}</div><div className="font-mono text-[.56rem] text-muted mt-1">{selected ? `${selected.valueType || MARKET_SOURCE_LABEL[selected.sourceKind ?? 'legacy']} · ${selected.asOf || 'No date'}` : 'No value selected'}</div><button type="button" className="tool-btn tool-btn-primary text-[.6rem] mt-2 disabled:opacity-40" disabled={!selected} onClick={() => setApplied(true)}>Use selected value in Partition</button>{applied && <div className="font-mono text-[.58rem] text-a mt-1">Selected value is ready for the Partition Tool.</div>}</div></header>
    <div className="overflow-x-auto"><table className="w-full min-w-[1180px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="w-16 px-3 py-2.5 text-left">Edit</th><th className="w-[21%] px-3 py-2.5 text-left">Valuation method</th><th className="w-[21%] px-3 py-2.5 text-left">Prepared by</th><th className="w-24 px-3 py-2.5 text-left">As of</th><th className="w-[18%] px-3 py-2.5 text-left">Reference / calculation</th><th className="w-28 px-3 py-2.5 text-right">Price / Unit</th><th className="w-32 px-4 py-2.5 text-right">Market Value</th><th className="w-20 px-4 py-2.5 text-center">Select</th></tr></thead><tbody>{MARKET_VALUE_ROW_ORDER.map((kind) => { const record = recordFor(kind); const editable = kind === 'comps' || kind === 'appraisal' || kind === 'income-model' || kind === 'construction-land'; const isEditing = editing === kind; const isManual = kind === 'comps' || kind === 'appraisal' || kind === 'construction-land'; const selectedRow = Boolean(record?.selected); const defaultIncomeModelValue = kind === 'income-model' && !record && noi ? noi / 0.05 : undefined; const value = kind === 'income-model' && isEditing && noi && Number(capRate) > 0 ? noi / (Number(capRate) / 100) : record?.marketValue ?? defaultIncomeModelValue; const displayedValue = isManual && isEditing ? Number(amount.replace(/[^0-9.]/g, '')) || 0 : value; const pricePerUnit = displayedValue !== undefined && unitCount ? displayedValue / unitCount : undefined; return <tr key={kind} className={`border-b last:border-b-0 border-border ${selectedRow ? 'bg-a/10' : ''}`}><td className="px-3 py-3">{editable ? isEditing ? <div className="flex gap-1"><button type="button" className="font-mono text-[.6rem] text-a hover:underline" onClick={() => saveEditor(kind)}>Save</button><button type="button" className="font-mono text-[.6rem] text-muted hover:underline" onClick={() => setEditing(null)}>Cancel</button></div> : <button type="button" className="font-mono text-[.6rem] text-a hover:underline" onClick={() => openEditor(kind)}>Edit</button> : <span className="text-muted">—</span>}</td><td className="px-3 py-3 font-semibold">{record?.valueType || MARKET_SOURCE_LABEL[kind]}</td><td className="px-3 py-3">{isManual && isEditing ? <input aria-label={`${MARKET_SOURCE_LABEL[kind]} prepared by`} value={provider} onChange={(event) => setProvider(event.target.value)} className="w-full border border-border rounded bg-surface px-2 py-1" /> : record?.provider || (kind === 'income-model' ? 'Partition Tool' : '—')}</td><td className="px-3 py-3 font-mono whitespace-nowrap">{isManual && isEditing ? <input aria-label={`${MARKET_SOURCE_LABEL[kind]} as of`} type="date" value={asOf} onChange={(event) => setAsOf(event.target.value)} className="w-full border border-border rounded bg-surface px-2 py-1" /> : record?.asOf || '—'}</td><td className="px-3 py-3 text-muted">{kind === 'income-model' && isEditing ? <label className="flex items-center gap-1.5">Cap rate <input aria-label="Income Model cap rate" value={capRate} onChange={(event) => setCapRate(event.target.value)} inputMode="decimal" className="w-16 border border-border rounded bg-surface px-1.5 py-0.5 text-right font-mono text-[.7rem]" />% × {money(noi ?? 0)} NOI</label> : isManual && isEditing ? <input aria-label={`${MARKET_SOURCE_LABEL[kind]} reference`} value={reference} onChange={(event) => setReference(event.target.value)} className="w-full border border-border rounded bg-surface px-2 py-1" /> : record?.source || (kind === 'income-model' && noi !== undefined ? `5.00% cap rate × ${money(noi)} NOI` : '—')}</td><td className="px-3 py-3 text-right font-mono font-bold text-a whitespace-nowrap" title={unitCount ? `${units} units` : 'Unit count unavailable'}>{pricePerUnit === undefined ? '—' : money(pricePerUnit)}</td><td className="px-4 py-3 text-right font-mono font-bold text-a">{isManual && isEditing ? <input aria-label={`${MARKET_SOURCE_LABEL[kind]} market value`} value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" className="w-28 border border-border rounded bg-surface px-2 py-1 text-right" /> : displayedValue === undefined ? '—' : money(displayedValue)}</td><td className="px-4 py-3 text-center"><button type="button" className={`rounded border px-2 py-1 font-mono text-[.58rem] uppercase tracking-[.05em] ${selectedRow ? 'border-a bg-a text-white' : 'border-border bg-surface hover:border-a'} disabled:cursor-not-allowed disabled:opacity-40`} disabled={!record && defaultIncomeModelValue === undefined} onClick={() => selectValue(kind, record, defaultIncomeModelValue)} aria-pressed={selectedRow}>{selectedRow ? 'Selected' : 'Select'}</button></td></tr>; })}</tbody></table></div>
    <footer className="px-4 py-3 bg-bg border-t border-border"><p className="text-[.72rem] text-muted">The selected row becomes this property&apos;s Market Value in the Partition Tool, with its provider and date retained as traceability.</p></footer>
  </article>;
}

function MarketValueSelectionGroupCard({ group, total, expanded, onToggle, children }: { group: DealGroup; total: number; expanded: boolean; onToggle: () => void; children: ReactNode }) {
  return <article className="card overflow-hidden border-l-[4px] border-l-a"><button type="button" onClick={onToggle} className="w-full px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3 items-center text-left cursor-pointer hover:bg-bg"><GroupHeading name={group.name} detail={`Group total · ${group.members.length} ${group.members.length === 1 ? 'property' : 'properties'}`} /><div className="flex items-center gap-6 text-right"><Metric label="Market Value" value={money(total)} /><span className="font-mono text-[.62rem] text-muted">{expanded ? '▴ Collapse' : '▾ Expand'}</span></div></button>{expanded && <div className="p-4 bg-bg flex flex-col gap-4">{children}</div>}</article>;
}

function MarketValueSelectionPropertyCard({ property, total, expanded, onToggle, children }: { property: string; total: number; expanded: boolean; onToggle: () => void; children: ReactNode }) {
  return <article className="card overflow-hidden border-l-[4px] border-l-a"><button type="button" onClick={onToggle} className="w-full px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3 items-center text-left cursor-pointer hover:bg-bg"><GroupHeading name={property} detail="Individual property" /><div className="flex items-center gap-6 text-right"><Metric label="Market Value" value={money(total)} /><span className="font-mono text-[.62rem] text-muted">{expanded ? '▴ Collapse' : '▾ Expand'}</span></div></button>{expanded && <div className="p-4 bg-bg flex flex-col gap-4">{children}</div>}</article>;
}

function LegacyMarketValueWorkspace({ records, incomeRecords, groups, onUpload, onAdd, onSelect, onRemove }: { records: MarketValueRecord[]; incomeRecords: IncomeExpenseRecord[]; groups: DealGroup[]; onUpload: (kind: MarketValueSource) => void; onAdd: (record: MarketValueRecord) => void; onSelect: (id: string) => void; onRemove: (id: string) => void }) {
  const propertyNames = [...groups.flatMap((group) => group.members.map((member) => member.property)), ...incomeRecords.map((record) => record.property), ...records.map((record) => record.property)]
    .reduce<string[]>((names, name) => names.some((existing) => propertyMatches(existing, name)) ? names : [...names, name], [])
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  const recordsFor = (property: string) => records.filter((record) => propertyMatches(record.property, property));
  const noiFor = (property: string) => incomeRecords.find((record) => propertyMatches(record.property, property))?.noi;

  return <section>
    <div className="mb-5"><div className="caption text-[.66rem] mb-1">Step 7 · Valuation report</div><h2 className="font-serif text-[1.55rem] font-bold">Market Value</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Upload a Broker&apos;s Opinion of Value or City Assessed Value from the toolbar. Keep each property&apos;s appraisal, income model, Construction / Land Value Model, and comps alongside its valuations.</p></div>
    <div className="note mb-5">A re-upload of the same report type will ask before replacing that type. Other valuation types remain available until you remove or replace them.</div>
    <div className="flex flex-col gap-5">
      {propertyNames.map((property) => <MarketValuePropertyWorkspace key={propertyKey(property)} property={property} records={recordsFor(property)} noi={noiFor(property)} onUpload={onUpload} onAdd={onAdd} onSelect={onSelect} onRemove={onRemove} />)}
    </div>
    {!propertyNames.length && <div className="note">Set up deal groups or upload a valuation report to begin.</div>}
    <GroupingNote />
  </section>;
}

type InlineMarketValueKind = 'appraisal' | 'income-model' | 'construction-land';

function MarketValuePropertyWorkspace({ property, records, noi, onUpload, onAdd, onSelect, onRemove }: { property: string; records: MarketValueRecord[]; noi?: number; onUpload: (kind: MarketValueSource) => void; onAdd: (record: MarketValueRecord) => void; onSelect: (id: string) => void; onRemove: (id: string) => void }) {
  const [entryKind, setEntryKind] = useState<InlineMarketValueKind | null>(null);
  const [amount, setAmount] = useState('');
  const [provider, setProvider] = useState('');
  const [asOf, setAsOf] = useState('');
  const [reference, setReference] = useState('');
  const [capRate, setCapRate] = useState('6');
  const selected = records.find((record) => record.selected) ?? records[0];
  const resetEntry = () => { setEntryKind(null); setAmount(''); setProvider(''); setAsOf(''); setReference(''); setCapRate('6'); };
  const save = () => {
    if (!entryKind) return;
    const rate = Number(capRate);
    const value = entryKind === 'income-model' ? (noi && rate > 0 ? noi / (rate / 100) : 0) : Number(amount.replace(/[^0-9.]/g, ''));
    if (!value) return;
    onAdd({ property, marketValue: value, asOf: asOf || new Date().toISOString().slice(0, 10), valueType: MARKET_SOURCE_LABEL[entryKind], provider: entryKind === 'income-model' ? 'Partition Tool' : provider || 'Manual entry', source: entryKind === 'income-model' ? `${rate.toFixed(2)}% cap rate × ${money(noi ?? 0)} NOI` : reference || 'Manual entry', sourceKind: entryKind, capRate: entryKind === 'income-model' ? rate : undefined });
    resetEntry();
  };
  return <article className="card overflow-hidden">
    <header className="px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3">
      <div><div className="font-serif text-[1.08rem] font-bold">{property}</div><div className="caption text-[.56rem] mt-1">{records.length} valuation {records.length === 1 ? 'source' : 'sources'} retained</div></div>
      <Metric label="Selected for Partition" value={money(selected?.marketValue ?? 0)} />
    </header>
    <div className="overflow-x-auto"><table className="w-full min-w-[840px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="px-4 py-2 text-left">Method</th><th className="px-3 py-2 text-left">Prepared by</th><th className="px-3 py-2 text-left">As of</th><th className="px-3 py-2 text-left">Reference</th><th className="px-3 py-2 text-right">Market Value / Use</th><th className="px-4 py-2 text-right">Remove</th></tr></thead><tbody>
      {records.map((record, index) => { const id = record.id ?? `legacy:${propertyKey(record.property)}:${record.source}:${index}`; return <tr key={id} className={`border-b border-border ${record.selected ? 'bg-a/10' : ''}`}><td className="px-4 py-2.5 font-semibold">{record.valueType || MARKET_SOURCE_LABEL[record.sourceKind ?? 'legacy']}</td><td className="px-3 py-2.5">{record.provider || '—'}</td><td className="px-3 py-2.5 font-mono">{record.asOf || '—'}</td><td className="px-3 py-2.5 text-muted">{record.source}</td><td className="px-3 py-2.5"><div className="flex items-center justify-end gap-2"><span className="font-mono font-bold text-a">{money(record.marketValue)}</span><button type="button" className={`rounded border px-2 py-1 font-mono text-[.58rem] uppercase tracking-[.05em] ${record.selected ? 'border-a bg-a text-white' : 'border-border bg-surface hover:border-a'}`} onClick={() => onSelect(id)} aria-pressed={Boolean(record.selected)}>{record.selected ? 'Using' : 'Use'}</button></div></td><td className="px-4 py-2.5 text-right"><button type="button" className="font-mono text-[.6rem] text-muted hover:text-red" onClick={() => onRemove(id)}>Remove</button></td></tr>; })}
      <tr className="border-b border-border bg-bg"><td colSpan={6} className="px-4 py-3"><div className="flex flex-wrap items-center gap-2"><span className="caption text-[.56rem] mr-1">Add for this property</span><button type="button" className="tool-btn text-[.61rem]" onClick={() => setEntryKind('appraisal')}>+ Appraisal</button><button type="button" className="tool-btn text-[.61rem]" onClick={() => setEntryKind('income-model')}>+ Income model</button><button type="button" className="tool-btn text-[.61rem]" onClick={() => setEntryKind('construction-land')}>+ Construction / Land Value Model</button><button type="button" className="tool-btn text-[.61rem]" onClick={() => onUpload('comps')}>↑ Upload comps</button></div></td></tr>
      {entryKind && <tr className="bg-bg"><td colSpan={6} className="px-4 py-4"><div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3 items-end"><div className="xl:col-span-5 caption text-[.6rem]">Add {MARKET_SOURCE_LABEL[entryKind]} for {property}</div>{entryKind === 'income-model' ? <><label className="text-[.72rem]">Cap rate (%)<input value={capRate} onChange={(event) => setCapRate(event.target.value)} inputMode="decimal" className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label><div className="text-[.72rem]"><div>Income &amp; Expenses NOI</div><div className="mt-1 font-mono font-bold text-a">{noi === undefined ? 'No NOI loaded' : money(noi)}</div></div><div className="text-[.72rem]"><div>Calculated value</div><div className="mt-1 font-mono font-bold text-a">{noi && Number(capRate) > 0 ? money(noi / (Number(capRate) / 100)) : '—'}</div></div></> : <><label className="text-[.72rem]">Value<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label><label className="text-[.72rem]">Prepared by<input value={provider} onChange={(event) => setProvider(event.target.value)} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label><label className="text-[.72rem]">Reference<input value={reference} onChange={(event) => setReference(event.target.value)} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label></>}<label className="text-[.72rem]">As of<input type="date" value={asOf} onChange={(event) => setAsOf(event.target.value)} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label><div className="flex gap-2"><button type="button" className="tool-btn tool-btn-primary text-[.61rem]" onClick={save}>Save</button><button type="button" className="tool-btn text-[.61rem]" onClick={resetEntry}>Cancel</button></div></div></td></tr>}
    </tbody></table></div>
  </article>;
}

function MarketValueTabView({ records, incomeRecords, groups, onUpload, onAdd, onSelect, onRemove }: { records: MarketValueRecord[]; incomeRecords: IncomeExpenseRecord[]; groups: DealGroup[]; expandedGroups: Set<string>; sortAsc: boolean; onToggleGroup: (id: string) => void; onUpload: (kind: MarketValueSource) => void; onAdd: (record: MarketValueRecord) => void; onSelect: (id: string) => void; onRemove: (id: string) => void }) {
  const [kind, setKind] = useState<MarketValueSource | null>(null); const [property, setProperty] = useState(''); const [provider, setProvider] = useState(''); const [asOf, setAsOf] = useState(''); const [amount, setAmount] = useState(''); const [reference, setReference] = useState(''); const [capRate, setCapRate] = useState('6');
  const allProperties = [...new Set([...groups.flatMap((group) => group.members.map((member) => member.property)), ...incomeRecords.map((record) => record.property), ...records.map((record) => record.property)])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const buckets = records.reduce<Map<string, { property: string; records: MarketValueRecord[] }>>((map, record) => { const existing = map.get(propertyKey(record.property)) ?? { property: record.property, records: [] }; existing.records.push(record); map.set(propertyKey(record.property), existing); return map; }, new Map());
  const saveManual = () => { const noi = incomeRecords.find((record) => propertyMatches(record.property, property))?.noi ?? 0; const rate = Number(capRate); const value = kind === 'income-model' ? (rate > 0 ? noi / (rate / 100) : 0) : Number(amount.replace(/[^0-9.]/g, '')); if (!kind || !property || !value) return; onAdd({ property, marketValue: value, asOf: asOf || new Date().toISOString().slice(0, 10), valueType: MARKET_SOURCE_LABEL[kind], provider: kind === 'income-model' ? 'Partition Tool' : provider || 'Manual entry', source: kind === 'income-model' ? `${rate.toFixed(2)}% cap rate × ${money(noi)} NOI` : reference || 'Manual entry', sourceKind: kind, capRate: kind === 'income-model' ? rate : undefined }); setKind(null); setAmount(''); setReference(''); };
  return <section><div className="mb-5"><div className="caption text-[.66rem] mb-1">Step 7 · Valuation report</div><h2 className="font-serif text-[1.55rem] font-bold">Market Value</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Keep every dated valuation by source. Choose one per property to send to the Partition Tool.</p></div><div className="card p-4 mb-5"><div className="caption text-[.6rem]">Add or update a valuation — the source type determines the required report or inputs</div><div className="flex flex-wrap gap-2 mt-2"><button type="button" className="tool-btn" onClick={() => onUpload('bov')}>↑ Upload BOV</button><button type="button" className="tool-btn" onClick={() => setKind('appraisal')}>+ Enter appraisal</button><button type="button" className="tool-btn" onClick={() => setKind('income-model')}>+ Set cap rate</button><button type="button" className="tool-btn" onClick={() => onUpload('city-appraised')}>↑ Upload city-value table</button><button type="button" className="tool-btn" onClick={() => setKind('construction-land')}>+ Enter land value</button></div>{kind && <div className="mt-4 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3"><label className="text-[.72rem]">Property<input list="market-properties" value={property} onChange={(event) => setProperty(event.target.value)} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label><datalist id="market-properties">{allProperties.map((name) => <option key={name} value={name} />)}</datalist>{kind === 'income-model' ? <label className="text-[.72rem]">Cap rate (%)<input value={capRate} onChange={(event) => setCapRate(event.target.value)} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" inputMode="decimal" /></label> : <><label className="text-[.72rem]">Value<input value={amount} onChange={(event) => setAmount(event.target.value)} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" inputMode="decimal" /></label><label className="text-[.72rem]">Prepared by<input value={provider} onChange={(event) => setProvider(event.target.value)} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label></>}<label className="text-[.72rem]">As of<input type="date" value={asOf} onChange={(event) => setAsOf(event.target.value)} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label>{kind !== 'income-model' && <label className="text-[.72rem] md:col-span-2">Reference<input value={reference} onChange={(event) => setReference(event.target.value)} className="mt-1 w-full border border-border rounded bg-surface px-2 py-1.5" /></label>}<div className="flex items-end gap-2"><button type="button" className="tool-btn tool-btn-primary" onClick={saveManual}>Save {MARKET_SOURCE_LABEL[kind]}</button><button type="button" className="tool-btn" onClick={() => setKind(null)}>Cancel</button></div></div>}</div><div className="flex flex-col gap-5">{[...buckets.values()].sort((a, b) => a.property.localeCompare(b.property, undefined, { numeric: true })).map((bucket) => <MarketValueCandidatesCard key={propertyKey(bucket.property)} property={bucket.property} records={bucket.records} onSelect={onSelect} onRemove={onRemove} />)}</div>{!records.length && <div className="note">No valuation entries yet. Upload a BOV or city-value table, enter an appraisal or land value, or build an Income Model from the Income &amp; Expenses NOI.</div>}<GroupingNote /></section>;
}
function MarketValueCandidatesCard({ property, records, onSelect, onRemove }: { property: string; records: MarketValueRecord[]; onSelect: (id: string) => void; onRemove: (id: string) => void }) { const selected = records.find((record) => record.selected) ?? records[0]; return <article className="card overflow-hidden"><header className="px-4 py-3 bg-surface2 border-b border-border flex justify-between gap-3"><div><div className="font-serif text-[1.08rem] font-bold">{property}</div><div className="caption text-[.56rem] mt-1">{records.length} valuation {records.length === 1 ? 'source' : 'sources'} retained</div></div><Metric label="Selected for Partition" value={money(selected?.marketValue ?? 0)} /></header><div className="overflow-x-auto"><table className="w-full min-w-[840px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="px-4 py-2 text-left">Method</th><th className="px-3 py-2 text-left">Prepared by</th><th className="px-3 py-2 text-left">As of</th><th className="px-3 py-2 text-left">Reference</th><th className="px-3 py-2 text-right">Value</th><th className="px-3 py-2 text-center">Use</th><th className="px-4 py-2 text-right">Remove</th></tr></thead><tbody>{records.map((record, index) => { const id = record.id ?? `${propertyKey(record.property)}-${record.source}-${index}`; return <tr key={id} className={`border-b last:border-b-0 border-border ${record.selected ? 'bg-a/10' : ''}`}><td className="px-4 py-2.5 font-semibold">{record.valueType || MARKET_SOURCE_LABEL[record.sourceKind ?? 'legacy']}</td><td className="px-3 py-2.5">{record.provider || '—'}</td><td className="px-3 py-2.5 font-mono">{record.asOf || '—'}</td><td className="px-3 py-2.5 text-muted">{record.source}</td><td className="px-3 py-2.5 text-right font-mono font-bold text-a">{money(record.marketValue)}</td><td className="px-3 py-2.5 text-center"><input type="radio" checked={Boolean(record.selected)} onChange={() => onSelect(id)} className="accent-[var(--a)]" aria-label={`Use ${record.valueType}`} /></td><td className="px-4 py-2.5 text-right"><button type="button" className="font-mono text-[.6rem] text-muted hover:text-red" onClick={() => onRemove(id)}>Remove</button></td></tr>; })}</tbody></table></div></article>; }

type ValuationCandidate = { id: string; method: string; provider: string; asOf: string; amount: number; reference: string; action: string };
function MarketValueConceptMockup() {
  const [selectedId, setSelectedId] = useState('appraisal');
  const [applied, setApplied] = useState(false);
  const [intake, setIntake] = useState<ValuationCandidate | null>(null);
  const [capRate, setCapRate] = useState(6);
  const noi = 321_507;
  const candidates: ValuationCandidate[] = [
    { id: 'broker', method: "Broker's Opinion of Value", provider: 'CBRE', asOf: 'Jul 18, 2026', amount: 4_250_000, reference: 'Opinion letter · CBRE Miami Multifamily', action: 'Upload BOV' },
    { id: 'appraisal', method: 'Appraisal', provider: 'Colliers Valuation & Advisory', asOf: 'May 31, 2026', amount: 4_150_000, reference: 'Appraisal report · MAI signed', action: 'Enter appraisal' },
    { id: 'income', method: 'Income Model', provider: 'Partition Tool', asOf: 'Aug 12, 2026', amount: capRate > 0 ? noi / (capRate / 100) : 0, reference: `${capRate.toFixed(2)}% cap rate × ${money(noi)} NOI`, action: 'Set cap rate' },
    { id: 'city', method: 'City Appraised Value', provider: 'Miami-Dade County via AppFolio', asOf: 'Jan 1, 2026', amount: 3_420_000, reference: 'City appraised-value table · AppFolio export', action: 'Upload city-value table' },
    { id: 'land', method: 'Construction / Land Value', provider: 'Land comparables', asOf: 'Jun 30, 2026', amount: 3_680_000, reference: '$184 / land SF × 20,000 SF', action: 'Enter land value' },
  ];
  const selected = candidates.find((candidate) => candidate.id === selectedId) ?? candidates[0]!;
  return <article className="card overflow-hidden mt-5 border-l-[4px] border-l-a"><header className="px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-4 items-center"><div><div className="caption text-[.6rem] text-a">Design mockup · sample data only</div><div className="font-serif text-[1.15rem] font-bold mt-1">600 SW 9 Ave</div><div className="caption text-[.58rem] mt-1">Multiple market-value opinions for one property</div></div><div className="text-right"><div className="caption text-[.56rem]">Selected for Partition</div><div className="font-mono font-bold text-a text-[1.05rem] mt-1">{money(selected.amount)}</div><div className="font-mono text-[.56rem] text-muted mt-1">{selected.method} · {selected.asOf}</div></div></header><div className="px-4 py-3 bg-bg border-b border-border"><div className="caption text-[.58rem]">Add or update a valuation — choose its source first</div><div className="flex flex-wrap gap-2 mt-2">{candidates.map((candidate) => <button key={candidate.id} type="button" className="tool-btn text-[.62rem]" onClick={() => setIntake(candidate)}>{candidate.action}</button>)}</div>{intake && <div className="mt-3 flex flex-wrap items-center gap-2 note border-l-red"><span><strong>Replace {intake.method}?</strong> This source already has a valuation; continuing replaces only that valuation type.</span><button type="button" className="tool-btn text-[.6rem]" onClick={() => setIntake(null)}>Cancel</button><button type="button" className="tool-btn tool-btn-danger text-[.6rem]" onClick={() => setIntake(null)}>Replace value</button></div>}</div><div className="overflow-x-auto"><table className="w-full min-w-[840px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="px-4 py-2.5 text-left">Valuation method</th><th className="px-3 py-2.5 text-left">Prepared by</th><th className="px-3 py-2.5 text-left">As of</th><th className="px-3 py-2.5 text-left">Reference / calculation</th><th className="px-3 py-2.5 text-right">Value</th><th className="w-14 px-4 py-2.5 text-center">Use</th></tr></thead><tbody>{candidates.map((candidate) => { const selectedRow = candidate.id === selectedId; return <tr key={candidate.id} className={`border-b last:border-b-0 border-border ${selectedRow ? 'bg-a/10' : ''}`}><td className="px-4 py-3 font-semibold">{candidate.method}</td><td className="px-3 py-3">{candidate.provider}</td><td className="px-3 py-3 font-mono">{candidate.asOf}</td><td className="px-3 py-3 text-muted">{candidate.id === 'income' ? <label className="flex items-center gap-1.5">Cap rate <input aria-label="Income Model cap rate" type="number" min="0" step="0.05" value={capRate} onChange={(event) => { setCapRate(Number(event.target.value) || 0); setApplied(false); }} className="w-16 border border-border rounded bg-surface px-1.5 py-0.5 text-right font-mono text-[.7rem]" />% × {money(noi)} NOI</label> : candidate.reference}</td><td className="px-3 py-3 text-right font-mono font-bold text-a">{money(candidate.amount)}</td><td className="px-4 py-3 text-center"><input type="radio" name="market-value-mockup" checked={selectedRow} onChange={() => { setSelectedId(candidate.id); setApplied(false); }} className="accent-[var(--a)] cursor-pointer" aria-label={`Use ${candidate.method}`} /></td></tr>; })}</tbody></table></div><footer className="px-4 py-3 bg-bg border-t border-border flex flex-wrap justify-between items-center gap-3"><p className="text-[.72rem] text-muted">The chosen row would become this property’s Market Value in the Partition Tool, with its provider and date retained as traceability.</p><div className="flex items-center gap-3"><button type="button" className="tool-btn tool-btn-primary" onClick={() => setApplied(true)}>Use selected value in Partition</button>{applied && <span className="font-mono text-[.62rem] text-a">Mockup only — nothing was changed.</span>}</div></footer></article>;
}
function MarketValueGroupCard({ group, records, expanded, onToggle }: { group: DealGroup; records: MarketValueRecord[]; expanded: boolean; onToggle: () => void }) { const total = records.reduce((sum, record) => sum + record.marketValue, 0); return <article className="card overflow-hidden border-l-[4px] border-l-a"><button type="button" onClick={onToggle} className="w-full px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3 items-center text-left cursor-pointer hover:bg-bg"><GroupHeading name={group.name} detail={`Group total · ${records.length} properties`} /><div className="flex gap-6 text-right"><Metric label="Market value" value={money(total)} /><span className="font-mono text-[.62rem] text-muted self-center">{expanded ? '▴ Collapse' : '▾ Expand'}</span></div></button>{expanded && <div className="p-4 bg-bg flex flex-col gap-4">{records.map((record) => <MarketValuePropertyCard key={record.property} record={record} nested />)}</div>}</article>; }
function MarketValuePropertyCard({ record, nested = false }: { record: MarketValueRecord; nested?: boolean }) { return <article className={`card overflow-hidden ${nested ? 'shadow-none' : ''}`}><header className="px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3"><div><div className="font-serif text-[1.08rem] font-bold">{record.property}</div><div className="caption text-[.56rem] mt-1">{[record.valueType, record.asOf].filter(Boolean).join(' · ') || 'Market Value report'}</div></div><Metric label="Market value" value={money(record.marketValue)} /></header><div className="grid grid-cols-1 sm:grid-cols-3 gap-3 px-4 py-3 text-[.75rem]"><Detail label="Value type" value={record.valueType || '—'} /><Detail label="As of" value={record.asOf || '—'} /><Detail label="Source" value={record.source || '—'} /></div></article>; }

type IncomeExpenseTotals = Pick<IncomeExpenseRecord, 'income' | 'expenses' | 'noi'>;
const incomeExpenseTotals = (records: readonly IncomeExpenseRecord[]): IncomeExpenseTotals => records.reduce((total, record) => ({ income: total.income + record.income, expenses: total.expenses + record.expenses, noi: total.noi + record.noi }), { income: 0, expenses: 0, noi: 0 });

function IncomeExpensesTabView({ records, groups, expandedGroups, collapsedProperties, sort, onToggleGroup, onToggleProperty, onUpload }: { records: IncomeExpenseRecord[]; groups: DealGroup[]; expandedGroups: Set<string>; collapsedProperties: Set<string>; sort: { key: 'name' | 'income' | 'expenses' | 'noi'; asc: boolean }; onToggleGroup: (id: string) => void; onToggleProperty: (property: string) => void; onUpload: () => void }) {
  const assignments = recordGroupAssignments(groups, records);
  const compare = (left: number, right: number) => (left - right) * (sort.asc ? 1 : -1);
  const compareNames = (left: string, right: string) => (sort.asc ? 1 : -1) * left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
  const grouped = groups.map((group) => ({ group, records: records.filter((_record, index) => assignments.get(index) === group.id) })).sort((left, right) => sort.key === 'name' ? compareNames(left.group.name, right.group.name) : compare(incomeExpenseTotals(left.records)[sort.key], incomeExpenseTotals(right.records)[sort.key]));
  const ungrouped = records.filter((_record, index) => !assignments.has(index)).sort((left, right) => sort.key === 'name' ? compareNames(left.property, right.property) : compare(left[sort.key], right[sort.key]));
  return <section><div className="mb-5"><div className="caption text-[.66rem] mb-1">Step 6 · AppFolio T12 report</div><h2 className="font-serif text-[1.55rem] font-bold">Income &amp; Expenses</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Upload an AppFolio T12 Income Statement or P&amp;L. The tool extracts total income, total expenses, and NOI; the same Groups workbook determines every roll-up.</p></div>{records.length === 0 ? <EmptyDataCard title="No Income & Expenses report imported" description="Upload the AppFolio T12 report, or use the manual template if an export is unavailable." onUpload={onUpload} button="↑ Upload AppFolio T12 Report" /> : <div className="flex flex-col gap-5">{grouped.map(({ group, records: groupRecords }) => <IncomeExpensesGroupCard key={group.id} group={group} records={groupRecords} expanded={expandedGroups.has(group.id)} onToggle={() => onToggleGroup(group.id)} />)}{ungrouped.map((record) => <IncomeExpensesPropertyCard key={record.property} record={record} collapsed={collapsedProperties.has(propertyKey(record.property))} onToggle={() => onToggleProperty(record.property)} />)}</div>}<GroupingNote /></section>;
}

function IncomeExpensesGroupCard({ group, records, expanded, onToggle }: { group: DealGroup; records: IncomeExpenseRecord[]; expanded: boolean; onToggle: () => void }) {
  const total = incomeExpenseTotals(records);
  const unmatchedMembers = group.members.filter((member) => !records.some((record) => propertyMatches(member.property, record.property)));
  return <article className="card overflow-hidden border-l-[4px] border-l-a"><button type="button" onClick={onToggle} className="w-full px-4 py-3 bg-surface2 border-b border-border flex flex-wrap gap-3 items-center text-left cursor-pointer hover:bg-bg"><GroupHeading name={group.name} detail={`Group total · ${group.members.length} properties`} /><IncomeExpenseMetrics total={total} className="ml-auto mr-5" /><span className="w-16 text-right font-mono text-[.62rem] text-muted self-center">{expanded ? '▴ Collapse' : '▾ Expand'}</span></button>{expanded && <div className="p-4 bg-bg flex flex-col gap-4">{records.map((record) => <IncomeExpensesPropertyCard key={record.property} record={record} displayName={group.members.find((member) => propertyMatches(member.property, record.property))?.property} nested />)}{unmatchedMembers.map((member) => <MissingIncomeExpensesPropertyCard key={member.property} member={member} />)}</div>}</article>;
}

function IncomeExpensesPropertyCard({ record, displayName = record.property, nested = false, collapsed = false, onToggle }: { record: IncomeExpenseRecord; displayName?: string; nested?: boolean; collapsed?: boolean; onToggle?: () => void }) {
  const cardClass = 'card overflow-hidden' + (nested ? ' shadow-none' : '');
  const detail = 'Report date: ' + (record.reportDate || 'Not reported') + ' · Date range: ' + (record.asOf || 'Not reported') + (record.source ? ' · ' + record.source : '');
  const propertyDetail = displayName !== record.property ? ' · AppFolio: ' + record.property : '';
  return <article className={cardClass}><header className="bg-surface2 border-b border-border"><button type="button" onClick={onToggle} className={'w-full px-4 py-3 flex flex-wrap justify-between gap-3 items-center text-left ' + (onToggle ? 'cursor-pointer hover:bg-bg' : '')}><div><div className="font-serif text-[1.08rem] font-bold">{displayName}</div><div className="caption text-[.56rem] mt-1">{detail + propertyDetail}</div></div><div className="flex gap-6 text-right items-center"><IncomeExpenseMetrics total={record} />{onToggle && <span className="font-mono text-[.62rem] text-muted self-center">{collapsed ? '▾ Expand' : '▴ Collapse'}</span>}</div></button></header>{!collapsed && onToggle && <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 px-4 py-3 text-[.75rem]"><Detail label="Report date" value={record.reportDate || 'Not reported'} /><Detail label="Date range" value={record.asOf || 'Not reported'} /><Detail label="Source" value={record.source || 'AppFolio T12 report'} /></div>}</article>;
}

function MissingIncomeExpensesPropertyCard({ member }: { member: GroupMember }) { return <article className="card border border-dashed border-border bg-surface px-4 py-3"><div className="font-serif text-[1.08rem] font-bold">{member.property}</div><WorkbookPropertyDetails member={member} /><div className="mt-2 font-mono text-[.61rem] text-muted">No Income &amp; Expenses record was found for this grouped property in the uploaded report.</div></article>; }

function IncomeExpenseMetrics({ total, className = '' }: { total: IncomeExpenseTotals; className?: string }) { return <div className={`flex gap-6 text-right ${className}`}><Metric label="Income" value={money(total.income)} /><Metric label="Expenses" value={money(total.expenses)} /><Metric label="NOI" value={money(total.noi)} /></div>; }

function GroupHeading({ name, detail }: { name: string; detail: string }) { return <div><div className="font-serif text-[1.12rem] font-bold">{name}</div><div className="caption text-[.58rem] mt-1">{detail}</div></div>; }

function Metric({ label, value }: { label: string; value: string }) { return <div><div className="caption text-[.56rem]">{label}</div><div className="font-mono font-bold text-a mt-1">{value}</div></div>; }
function Detail({ label, value }: { label: string; value: string }) { return <div><div className="caption text-[.56rem]">{label}</div><div className="mt-1 font-mono">{value}</div></div>; }
function EmptyDataCard({ title, description, button, onUpload }: { title: string; description: string; button: string; onUpload: () => void }) { return <div className="card text-center py-16 px-6 border-2 border-dashed border-border"><div className="font-serif text-[1.25rem] font-bold">{title}</div><p className="text-muted max-w-md mx-auto mt-2 text-[.78rem]">{description}</p><button type="button" className="tool-btn tool-btn-primary mt-5" onClick={onUpload}>{button}</button></div>; }
function GroupingNote() { return <div className="mt-5 note max-w-5xl">The Groups workbook controls the roll-ups. Grouped properties remain separately available when you expand their group; properties without a Group remain individual.</div>; }

function GroupsTab({ groups, properties, onAdd, onUpdate, onRemove, onToggleMember, onUpload }: { groups: DealGroup[]; properties: PropertySchedule[]; onAdd: () => void; onUpdate: (id: string, patch: Partial<DealGroup>) => void; onRemove: (id: string) => void; onToggleMember: (groupId: string, property: PropertySchedule) => void; onUpload: () => void }) {
  return <section><div className="flex flex-wrap justify-between items-end gap-4 mb-5"><div><div className="caption text-[.66rem] mb-1">Step 1 · Selection-unit setup</div><h2 className="font-serif text-[1.55rem] font-bold">Groups</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Define combined lots and economic packages here. This mapping controls the totals sent to the Partition Tool and the collapsed view in Remaining Depreciation; it never merges the underlying tax schedules.</p></div><button type="button" className="tool-btn tool-btn-primary" onClick={onAdd}>+ Add group</button></div>{properties.length === 0 && <div className="note mb-4">Create group names now if useful. After uploading tax returns, return here to assign the extracted properties to each group.<button type="button" className="ml-2 underline text-a cursor-pointer" onClick={onUpload}>Upload tax returns</button></div>}<div className="grid grid-cols-1 xl:grid-cols-2 gap-5">{groups.map((group) => <GroupCard key={group.id} group={group} properties={properties} onUpdate={onUpdate} onRemove={onRemove} onToggleMember={onToggleMember} />)}{groups.length === 0 && <div className="card p-8 text-center text-muted"><div className="font-serif text-[1.15rem] font-bold text-text">No groups defined</div><p className="max-w-md mx-auto mt-2 text-[.78rem]">Add only properties that should be selected as one combined lot or economic package. Ungrouped properties remain individual selection units.</p><button type="button" onClick={onAdd} className="tool-btn tool-btn-primary mt-5">+ Add first group</button></div>}</div></section>;
}

function GroupCard({ group, properties, onUpdate, onRemove, onToggleMember }: { group: DealGroup; properties: PropertySchedule[]; onUpdate: (id: string, patch: Partial<DealGroup>) => void; onRemove: (id: string) => void; onToggleMember: (groupId: string, property: PropertySchedule) => void }) { return <article className="card overflow-hidden"><header className="px-4 py-3 bg-surface2 border-b border-border flex justify-between gap-3"><div><div className="caption text-[.58rem]">Combined lot / economic package</div><input aria-label="Group name" value={group.name} onChange={(event) => onUpdate(group.id, { name: event.target.value })} className="mt-1 bg-transparent border-b border-border focus:border-ink outline-none font-serif text-[1.08rem] font-bold w-60" /></div><button type="button" onClick={() => onRemove(group.id)} className="font-mono text-[.6rem] uppercase text-muted hover:text-red cursor-pointer">Remove</button></header><div className="p-4"><div className="font-mono text-[.61rem] uppercase tracking-[.07em] text-muted mb-2">Member properties</div>{properties.length === 0 ? <p className="text-[.75rem] text-muted">Property choices will appear after tax-return import.</p> : <div className="flex flex-col gap-2">{properties.map((property) => <label key={property.id} className="flex gap-2.5 items-start cursor-pointer"><input type="checkbox" checked={hasMember(group, property)} onChange={() => onToggleMember(group.id, property)} className="mt-0.5 accent-[var(--a)]" /><span><span className="font-semibold text-[.78rem]">{property.property}</span><span className="block font-mono text-[.61rem] text-muted mt-0.5">{property.entity || 'Entity not detected'}</span></span></label>)}</div>}</div></article>; }

function DataTabView({ taxYear, setTaxYear, properties, groups, assignments, sortAsc, importing, progress, importError, importReport, onUpload, expandedGroups, collapsedProperties, warnings, onToggleExpanded, onTogglePropertyCollapsed, onUpdateProperty, onUpdateComponent, onGoGroups }: { taxYear: number; setTaxYear: (year: number) => void; properties: PropertySchedule[]; groups: DealGroup[]; assignments: Map<string, string>; sortAsc: boolean; importing: boolean; progress: ExtractionProgress | null; importError: string | null; importReport: TaxReturnImportReport | null; onUpload: () => void; expandedGroups: Set<string>; collapsedProperties: Set<string>; warnings: string[]; onToggleExpanded: (id: string) => void; onTogglePropertyCollapsed: (id: string) => void; onUpdateProperty: (id: string, patch: Partial<Omit<PropertySchedule, 'id' | 'schedules'>>) => void; onUpdateComponent: (propertyId: string, componentId: string, patch: Partial<ScheduleItem>) => void; onGoGroups: () => void }) {
  const groupedIds = new Set(assignments.keys());
  const byName = (a: string, b: string) => (sortAsc ? 1 : -1) * a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  const sortedGroups = [...groups].sort((a, b) => byName(a.name, b.name));
  const sortedUngrouped = properties.filter((property) => !groupedIds.has(property.id)).sort((a, b) => byName(a.property, b.property));
  return <section>
    <div className="flex flex-wrap justify-between items-end gap-4 mb-5"><div><div className="caption text-[.66rem] mb-1">Step 2 · Tax-return data extraction</div><h2 className="font-serif text-[1.55rem] font-bold">Remaining Tax Basis and Depreciation</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Grouped properties collapse to one selection-unit total. Expand a group to review the underlying property schedules, remaining basis, and current-year depreciation.</p></div><label className="flex items-center gap-1.5 border-[1.5px] border-border rounded-[3px] bg-surface px-2.5 py-1.5"><span className="font-mono text-[.59rem] uppercase tracking-[.07em] text-muted">Tax year</span><input value={taxYear} onChange={(event) => setTaxYear(Number(event.target.value) || taxYear)} className="w-11 bg-transparent text-right outline-none font-mono text-[.74rem] font-bold" inputMode="numeric" /></label></div>
    {importReport && <TaxReturnImportErrorReport key={`${importReport.importedTotals.basis}:${importReport.importedTotals.depreciation}:${importReport.partitionTotals.basis}:${importReport.partitionTotals.depreciation}`} report={importReport} />}
    {warnings.length > 0 && <div className="mb-4 note border-l-red">{warnings.map((warning) => <div key={warning}>{warning}</div>)}</div>}
    {importing && <ImportProgress progress={progress} />}{importError && !importing && <div className="mb-4 note border-l-red" role="alert"><div className="font-bold">Import failed</div><div className="mt-1">{importError}</div><div className="mt-1 text-muted">Refresh the page and try again. If it keeps failing, the PDF may be scanned images rather than text.</div></div>}
    {properties.length === 0 ? (!importing && <div className="card text-center py-16 px-6 border-2 border-dashed border-border"><div className="font-serif text-[1.25rem] font-bold">No tax returns imported</div><p className="text-muted max-w-md mx-auto mt-2 text-[.78rem]">Drag and drop the Form 1065 PDF packages anywhere on this page, or use the upload button. The importer creates the property schedules automatically.</p><button type="button" className="tool-btn tool-btn-primary mt-5" onClick={onUpload}>↑ Upload tax return PDFs</button></div>) : <div className="flex flex-col gap-5">{sortedGroups.map((group) => { const members = properties.filter((property) => assignments.get(property.id) === group.id); return <GroupedSchedule key={group.id} group={group} properties={members} workbookMembers={group.members} taxYear={taxYear} expanded={expandedGroups.has(group.id)} collapsedProperties={collapsedProperties} onToggle={() => onToggleExpanded(group.id)} onTogglePropertyCollapsed={onTogglePropertyCollapsed} onUpdateProperty={onUpdateProperty} onUpdateComponent={onUpdateComponent} />; })}{sortedUngrouped.map((property) => <PropertyScheduleCard key={property.id} property={property} taxYear={taxYear} collapsed={collapsedProperties.has(property.id)} onToggleCollapsed={() => onTogglePropertyCollapsed(property.id)} onUpdateProperty={onUpdateProperty} onUpdateComponent={onUpdateComponent} />)}</div>}
    <div className="mt-5 note max-w-5xl">The Groups tab controls these roll-ups. Changes to the workbook-derived membership update both the totals here and the values sent to the Partition Tool.<button type="button" onClick={onGoGroups} className="ml-2 underline text-a cursor-pointer">Open Groups</button></div>
  </section>;
}

function LegacyDataTabView({ taxYear, setTaxYear, properties, groups, assignments, expandedGroups, warnings, documents, onToggleExpanded, onUpdateProperty, onUpdateComponent, onGoGroups }: { taxYear: number; setTaxYear: (year: number) => void; properties: PropertySchedule[]; groups: DealGroup[]; assignments: Map<string, string>; expandedGroups: Set<string>; warnings: string[]; documents: string[]; onToggleExpanded: (id: string) => void; onUpdateProperty: (id: string, patch: Partial<Omit<PropertySchedule, 'id' | 'schedules'>>) => void; onUpdateComponent: (propertyId: string, componentId: string, patch: Partial<ScheduleItem>) => void; onGoGroups: () => void }) {
  const groupedIds = new Set(assignments.keys());
  return <section><div className="flex flex-wrap justify-between items-end gap-4 mb-5"><div><div className="caption text-[.66rem] mb-1">Step 2 · Tax-return data extraction</div><h2 className="font-serif text-[1.55rem] font-bold">Data</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Grouped properties collapse to one selection-unit total. Expand a group to review the underlying property schedules, remaining basis, and current-year depreciation.</p></div><label className="flex items-center gap-1.5 border-[1.5px] border-border rounded-[3px] bg-surface px-2.5 py-1.5"><span className="font-mono text-[.59rem] uppercase tracking-[.07em] text-muted">Tax year</span><input value={taxYear} onChange={(event) => setTaxYear(Number(event.target.value) || taxYear)} className="w-11 bg-transparent text-right outline-none font-mono text-[.74rem] font-bold" inputMode="numeric" /></label></div>{documents.length > 0 && <div className="mb-4 flex flex-wrap gap-2 items-center"><span className="caption text-[.61rem]">Imported returns</span>{documents.map((document) => <span key={document} className="font-mono text-[.65rem] border border-border rounded px-2 py-1 bg-surface">{document}</span>)}</div>}{warnings.length > 0 && <div className="mb-4 note border-l-red">{warnings.map((warning) => <div key={warning}>{warning}</div>)}</div>}{properties.length === 0 ? <div className="card text-center py-16 px-6"><div className="font-serif text-[1.25rem] font-bold">No tax returns imported</div><p className="text-muted max-w-md mx-auto mt-2 text-[.78rem]">Upload the Form 1065 packages above. The importer creates the property schedules automatically.</p></div> : <div className="flex flex-col gap-5">{groups.map((group) => { const members = properties.filter((property) => assignments.get(property.id) === group.id); return members.length ? <GroupedSchedule key={group.id} group={group} properties={members} taxYear={taxYear} expanded={expandedGroups.has(group.id)} onToggle={() => onToggleExpanded(group.id)} onUpdateProperty={onUpdateProperty} onUpdateComponent={onUpdateComponent} /> : null; })}{properties.filter((property) => !groupedIds.has(property.id)).map((property) => <PropertyScheduleCard key={property.id} property={property} taxYear={taxYear} onUpdateProperty={onUpdateProperty} onUpdateComponent={onUpdateComponent} />)}</div>}<div className="mt-5 note max-w-5xl">The Groups tab controls these roll-ups. Changes to the workbook-derived membership update both the totals here and the values sent to the Partition Tool.<button type="button" onClick={onGoGroups} className="ml-2 underline text-a cursor-pointer">Open Groups</button></div></section>;
}

function DepreciationTab({ taxYear, setTaxYear, properties, groups, groupedIds, expandedGroups, warnings, documents, onToggleExpanded, onUpdateProperty, onUpdateComponent, onGoGroups }: { taxYear: number; setTaxYear: (year: number) => void; properties: PropertySchedule[]; groups: DealGroup[]; groupedIds: Set<string>; expandedGroups: Set<string>; warnings: string[]; documents: string[]; onToggleExpanded: (id: string) => void; onUpdateProperty: (id: string, patch: Partial<Omit<PropertySchedule, 'id' | 'schedules'>>) => void; onUpdateComponent: (propertyId: string, componentId: string, patch: Partial<ScheduleItem>) => void; onGoGroups: () => void }) {
  // Legacy visual retained during transition to the Data tab.
  // @ts-expect-error The Data tab above owns the workbook-based group mapping.
  return <section><div className="flex flex-wrap justify-between items-end gap-4 mb-5"><div><div className="caption text-[.66rem] mb-1">Step 2 · Tax return schedule extraction</div><h2 className="font-serif text-[1.55rem] font-bold">Remaining Depreciation by Property</h2><p className="mt-1 text-[.78rem] text-muted max-w-3xl">Groups are collapsed to a single total. Expand a group to inspect every individual property and its tax-return depreciation sections.</p></div><label className="flex items-center gap-1.5 border-[1.5px] border-border rounded-[3px] bg-surface px-2.5 py-1.5"><span className="font-mono text-[.59rem] uppercase tracking-[.07em] text-muted">Tax year</span><input value={taxYear} onChange={(event) => setTaxYear(Number(event.target.value) || taxYear)} className="w-11 bg-transparent text-right outline-none font-mono text-[.74rem] font-bold" inputMode="numeric" /></label></div>{documents.length > 0 && <div className="mb-4 flex flex-wrap gap-2 items-center"><span className="caption text-[.61rem]">Imported returns</span>{documents.map((document) => <span key={document} className="font-mono text-[.65rem] border border-border rounded px-2 py-1 bg-surface">{document}</span>)}</div>}{warnings.length > 0 && <div className="mb-4 note border-l-red">{warnings.map((warning) => <div key={warning}>{warning}</div>)}</div>}{properties.length === 0 ? <div className="card text-center py-16 px-6"><div className="font-serif text-[1.25rem] font-bold">No tax returns imported</div><p className="text-muted max-w-md mx-auto mt-2 text-[.78rem]">Upload the Form 1065 packages above. The importer creates the property schedules automatically.</p></div> : <div className="flex flex-col gap-5">{groups.filter((group) => group.members.length).map((group) => { const members = properties.filter((property) => group.members.includes(property.id)); return <GroupedSchedule key={group.id} group={group} properties={members} taxYear={taxYear} expanded={expandedGroups.has(group.id)} onToggle={() => onToggleExpanded(group.id)} onUpdateProperty={onUpdateProperty} onUpdateComponent={onUpdateComponent} />; })}{properties.filter((property) => !groupedIds.has(property.id)).map((property) => <PropertyScheduleCard key={property.id} property={property} taxYear={taxYear} onUpdateProperty={onUpdateProperty} onUpdateComponent={onUpdateComponent} />)}</div>}<div className="mt-5 note max-w-5xl">The Groups tab controls these roll-ups. Return there to change membership; the group totals and the export to the Partition Tool update from the same mapping.<button type="button" onClick={onGoGroups} className="ml-2 underline text-a cursor-pointer">Open Groups</button></div></section>;
}

/** Visible while PDFs are being read so a long import never looks frozen. */
function ImportProgress({ progress }: { progress: ExtractionProgress | null }) {
  const fraction = progress ? Math.min(1, ((progress.fileIndex - 1) + progress.page / Math.max(1, progress.pageCount)) / Math.max(1, progress.fileCount)) : 0;
  return <div className="card mb-5 px-6 py-5 border-l-[4px] border-l-a" role="status" aria-live="polite"><div className="flex items-center gap-3"><span className="inline-block h-5 w-5 shrink-0 animate-spin rounded-full border-[3px] border-a border-t-transparent" aria-hidden="true" /><div className="min-w-0"><div className="font-serif text-[1.15rem] font-bold">Reading tax returns…</div><div className="mt-0.5 font-mono text-[.66rem] text-muted truncate">{progress ? `File ${progress.fileIndex} of ${progress.fileCount} · ${progress.file} · page ${progress.page} of ${progress.pageCount}` : 'Opening the PDF files…'}</div></div><div className="ml-auto font-mono text-[.9rem] font-bold text-a">{Math.round(fraction * 100)}%</div></div><div className="mt-3 h-2 w-full rounded bg-surface2 overflow-hidden"><div className="h-full bg-a transition-[width] duration-200" style={{ width: `${Math.max(3, fraction * 100)}%` }} /></div><div className="mt-2 font-mono text-[.6rem] uppercase tracking-[.07em] text-muted">Runs locally in your browser — nothing is uploaded</div></div>;
}

function GroupedSchedule({ group, properties, workbookMembers = group.members, taxYear, expanded, collapsedProperties = new Set<string>(), onToggle, onTogglePropertyCollapsed, onUpdateProperty, onUpdateComponent }: { group: DealGroup; properties: PropertySchedule[]; workbookMembers?: GroupMember[]; taxYear: number; expanded: boolean; collapsedProperties?: Set<string>; onToggle: () => void; onTogglePropertyCollapsed?: (id: string) => void; onUpdateProperty: (id: string, patch: Partial<Omit<PropertySchedule, 'id' | 'schedules'>>) => void; onUpdateComponent: (propertyId: string, componentId: string, patch: Partial<ScheduleItem>) => void }) {
  const total = totals(properties);
  const unmatchedMembers = workbookMembers.filter((member) => !properties.some((property) => propertyMatches(member.property, property.property)));
  return <article className="card overflow-hidden border-l-[4px] border-l-a"><button type="button" onClick={onToggle} className="w-full px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3 items-center text-left cursor-pointer hover:bg-bg"><GroupHeading name={group.name} detail={`Group total · ${workbookMembers.length} properties`} /><div className="flex gap-7 text-right"><div><div className="caption text-[.56rem]">Basis left</div><div className="font-mono font-bold text-a mt-1">{money(total.basis)}</div></div><div><div className="caption text-[.56rem]">Depreciation {taxYear}</div><div className="font-mono font-bold text-yellow mt-1">{money(total.depreciation)}</div></div><div className="font-mono text-muted self-center">{expanded ? '▴ Collapse' : '▾ Expand'}</div></div></button>{expanded && <div className="p-4 bg-bg flex flex-col gap-4">{properties.map((property) => <PropertyScheduleCard key={property.id} property={property} taxYear={taxYear} collapsed={collapsedProperties.has(property.id)} onToggleCollapsed={onTogglePropertyCollapsed ? () => onTogglePropertyCollapsed(property.id) : undefined} onUpdateProperty={onUpdateProperty} onUpdateComponent={onUpdateComponent} nested />)}{unmatchedMembers.map((member) => <article key={member.property} className="border border-border rounded-[3px] bg-surface px-4 py-3"><div className="font-serif text-[1rem] font-bold">{member.property}</div><WorkbookPropertyDetails member={member} /><div className="mt-2 font-mono text-[.61rem] text-muted">No matching tax-return schedule has been imported for this property yet.</div></article>)}</div>}</article>;
}

function PropertyScheduleCard({ property, taxYear, collapsed = false, onToggleCollapsed, onUpdateProperty, onUpdateComponent, nested = false }: { property: PropertySchedule; taxYear: number; collapsed?: boolean; onToggleCollapsed?: () => void; onUpdateProperty: (id: string, patch: Partial<Omit<PropertySchedule, 'id' | 'schedules'>>) => void; onUpdateComponent: (propertyId: string, componentId: string, patch: Partial<ScheduleItem>) => void; nested?: boolean }) {
  const hasAccelerated = property.schedules.some((item) => item.method === 'MACRS / accelerated');
  const total = totals([property]);
  return <article className={`card overflow-hidden ${nested ? 'shadow-none' : ''}`}><header className="px-4 py-3 bg-surface2 border-b border-border flex flex-wrap justify-between gap-3 items-start"><div className="grid gap-1.5"><input aria-label="Property name" value={property.property} onChange={(event) => onUpdateProperty(property.id, { property: event.target.value })} className="bg-transparent border-b border-border focus:border-ink outline-none font-serif text-[1.08rem] font-bold w-60" /><div className="font-mono text-[.61rem] uppercase tracking-[.07em] text-muted">{property.entity} · {property.source}</div></div><div className="flex flex-wrap items-center justify-end gap-x-5 gap-y-2 text-right"><span className={`font-mono text-[.59rem] uppercase tracking-[.06em] rounded px-1.5 py-1 ${hasAccelerated ? 'bg-a-light text-a' : 'bg-surface border border-border text-muted'}`}>{hasAccelerated ? 'MACRS included' : 'Straight-line only'}</span><div><div className="caption text-[.56rem]">Basis left after {taxYear} deduction</div><div className="font-mono font-bold text-a">{money(total.basis)}</div></div><div><div className="caption text-[.56rem]">Depreciation {taxYear}</div><div className="font-mono font-bold text-yellow">{money(total.depreciation)}</div></div>{onToggleCollapsed && <button type="button" onClick={onToggleCollapsed} className="font-mono text-[.62rem] text-muted hover:text-text cursor-pointer">{collapsed ? '▾ Expand' : '▴ Collapse'}</button>}</div></header>{!collapsed && <div className="overflow-x-auto"><table className="w-full min-w-[620px] text-[.73rem]"><thead className="font-mono uppercase tracking-[.07em] text-[.58rem] text-muted border-b border-border"><tr><th className="text-left px-4 py-2.5">Depreciable section</th><th className="text-left px-3 py-2.5">Method</th><th className="text-right px-3 py-2.5">Basis left after {taxYear} deduction</th><th className="text-right px-3 py-2.5">Recovery / est. left</th><th className="text-right px-4 py-2.5">{taxYear} deduction</th></tr></thead><tbody>{property.schedules.map((item) => <tr key={item.id} className="border-b last:border-b-0 border-border"><td className="px-4 py-2.5 font-semibold">{item.label}</td><td className="px-3 py-2.5"><span className={`font-mono text-[.58rem] uppercase tracking-[.04em] ${item.method === 'MACRS / accelerated' ? 'text-a font-bold' : 'text-muted'}`}>{item.method}</span></td><td className="px-3 py-2.5"><CurrencyField label={`Basis left after ${taxYear} deduction`} value={basisLeft(item)} onChange={(value) => onUpdateComponent(property.id, item.id, { basis: value + item.annual })} /></td><td className="px-3 py-2.5 text-right font-mono text-muted">{item.recoveryPeriod}{item.yearsLeft ? ` / ${item.yearsLeft} yrs` : ''}</td><td className="px-4 py-2.5"><NumberField label={`${taxYear} deduction`} value={item.annual} onChange={(value) => onUpdateComponent(property.id, item.id, { annual: value })} tone="text-yellow" /></td></tr>)}</tbody><tfoot className="bg-surface2 border-t-[1.5px] border-border"><tr><td colSpan={2} className="px-4 py-3 font-mono text-[.57rem] uppercase tracking-[.07em] text-muted">Property totals → Partition Tool</td><td className="px-3 py-3 text-right font-mono text-[1rem] font-bold text-a">{money(total.basis)}</td><td /><td className="px-4 py-3 text-right font-mono text-[1rem] font-bold text-yellow">{money(total.depreciation)}</td></tr></tfoot></table></div>}</article>;
}

function CurrencyField({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) { return <div className="flex items-center justify-end gap-0.5 border-b border-border focus-within:border-ink"><span className="font-mono font-bold">$</span><input aria-label={label} value={value ? value.toLocaleString('en-US', { maximumFractionDigits: 2 }) : ''} onChange={(event) => onChange(numeric(event.target.value))} inputMode="decimal" placeholder="0" className="min-w-0 flex-1 bg-transparent outline-none text-right font-mono font-bold" /></div>; }

function NumberField({ label, value, onChange, tone = '' }: { label: string; value: number; onChange: (value: number) => void; tone?: string }) { return <input aria-label={label} value={value || ''} onChange={(event) => onChange(numeric(event.target.value))} inputMode="decimal" placeholder="0" className={`w-full bg-transparent border-b border-border focus:border-ink outline-none text-right font-mono font-bold ${tone}`} />; }
