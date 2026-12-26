/* Shapes shared by the modules of the interface, for the type check (`npm run typecheck`). Types only: nothing
 * here is loaded by the page. */

/** A project record as the API sends it (the fields the interface reads; others may come). */
export interface Project {
  id: number;
  name: string;
  description: string;
  task: string;
  classes: string[];
  origin?: unknown;
  keypoint_names?: string[];
  keypoint_flip_pairs?: number[][] | null;
  keypoint_skeleton?: number[][];
  attributes?: any[];
  [field: string]: any;
}

/** A job of the project (the activity strip and the queue). */
export interface Job {
  id: number;
  kind: string;
  status: string;
  [field: string]: any;
}

/** A link of the project to an annotation tool (CVAT) or to FiftyOne. */
export interface Link {
  tool: string;
  [field: string]: any;
}

/** One step panel of the project page, as `createStepper` mounts it; each panel offers the parts it has. */
export interface Panel {
  mounted?: boolean;
  node?: HTMLElement;
  refresh?: () => unknown;
  count?: () => Promise<unknown>;
  reveal?: (...args: any[]) => unknown;
  [member: string]: any;
}

/**
 * The state of one project page. `initProject` (pages/project.js) creates it with every field below, so a field is
 * never made up halfway; each field names who writes it and who reads it.
 */
export interface Ctx {
  /** Project id, from the address (project.js; everyone). */
  id: number;
  /** The project record, null until the first read (project.js writes; all read). */
  project: Project | null;
  /** The step on screen (stepper.js writes; all read). */
  tab: string;
  /** Jobs of the project, newest first (project_jobs.js writes; overview, quick_apply read). */
  jobs: Job[];
  /** Work that leaving the page would lose, such as an upload (images.js writes; project.js reads). */
  busy: Set<string>;
  /** Last status seen per job id (project_jobs.js). */
  jobStatus: Map<number, string>;
  /** Job id -> the tab reserved for its App, or null (external.js writes; project_jobs.js reads). */
  openWhenDone: Map<number, unknown>;
  /** Stops the activity polling (project_jobs.js writes; project.js reads). */
  stopPolling: () => void;
  /** Redraws the step header (project.js writes; stepper.js calls it on a step change). */
  renderHeader: () => void;
  /** The title row slot of the page for the way on of the overview (project.js writes; null when the page has none). */
  primarySlot: () => HTMLElement | null;
  /** Opens the settings of the project (project.js writes; the sidebar button calls it). */
  /** The step panels by name: a stand-in until the step's module loads, then the panel (lazy_steps.js writes; all read). */
  panels: Record<string, Panel>;
  /** The tabs inside each step by step name, each with `select(id)` and `current()` (stepper.js writes; project.js reads). */
  subtabs: Record<string, { select: (id: string, focus?: boolean, address?: boolean) => void; current: () => string | null; currentLabel?: () => string }>;
  /** Runs whose weights went with a deleted model (models.js writes; training.js reads). */
  weightless: Set<number>;
  /** Links of the project to CVAT and FiftyOne (project.js writes; sync, external read). */
  links: Link[];
  /** The sync state per tool (sync.js). */
  syncTool: Record<string, unknown>;
  /** Sync notices the person dismissed (sync.js). */
  syncDismissed: Set<string>;
  /** Whether CVAT is set up, null until the Annotations step read it (external_cvat.js writes; the sync block reads). */
  cvatReady: boolean | null;
  /** Whether the first read of the jobs happened (project_jobs.js). */
  jobsSeen: boolean;
  /** Set by the Overview's "Add images"; the Images step opens its dialog and clears it (#1686). */
  openNewTask: boolean;
  /** Called after each redraw of the activity strip (project_jobs.js calls; panels add). */
  watchers: Array<() => void>;
  /** Answer of GET /annotate: sessions and edited images (edited.js writes; panels read). */
  pendingAnnotations: object | null;
  fiftyoneEdited: object | null;
  /** Called with it each time it is read (edited.js). */
  editedWatchers: Array<(data: unknown) => void>;
  /** The project no longer exists (project.js writes; project.js reads). */
  gone: boolean;
  /** Whether a step was already shown, so the next one pushes history (stepper.js). */
  shown: boolean;
  /** The jobs poll is failing (project_jobs.js writes; shell/connection.js reads). */
  pollFailing: boolean;
  /** The lists (versions, runs, models) whose read failed: their steps say so instead of "none". */
  unread: Record<string, boolean>;
  /** Whether the version and run counts were asked, even if one failed (project.js writes; stepper reads). */
  countsRead: boolean;
  /** Number of runs, null until read (step_counts.js writes; stepper, datasets read). */
  runCount: number | null;
  /** Number of runs queued or running (step_counts.js writes; stepper reads). */
  runActive: number;
  /** The first read of the runs and of the models, shared by the count and the step (step_counts.js keeps it, #2112). */
  firstReads: { runs: object, models: object };
  /** The runs, null until read (step_counts.js writes; overview reads). */
  runs: object[] | null;
  /** Number of models, null until read (step_counts.js writes; stepper reads). */
  modelCount: number | null;
  /** The models, null until read (step_counts.js writes; overview reads). */
  models: object[] | null;
  /** Number of the current model (step_counts.js writes; stepper reads). */
  currentModel: number | null;
  /** Number of dataset versions (step_counts.js writes; stepper reads). */
  datasetCount: number | null;
  /** The dataset versions, null until read (step_counts.js writes; overview reads). */
  versions: object[] | null;
  /** The tasks of the project, null until read (external.js writes; sync, external read). */
  taskNames: Map<number, string>;
  taskTotal: number;
  cvatTask: object | null;
  /** Whether the similarity map exists and its clusters, null until read (explore.js writes; stepper reads). */
  map: { ready: boolean, clusters: number } | null;
  /** The ids selected in the curation grid (curation.js writes; external.js reads). */
  curationSelected: (() => number[]) | null;
  /** The ids of the images selected in the gallery (Images step); null until the step is built. */
  gallerySelected: (() => string[]) | null;
  /** Redraws the sync card (sync.js writes; project_jobs.js reads). */
  syncDraw: (() => void) | null;
  /** Redraws the CVAT card (external.js writes; sync.js reads). */
  cvatDraw: ((redraw?: boolean) => void) | null;
  /** Jobs of "Edit in FiftyOne" started from the viewer (images.js adds; quick_apply.js reads). */
  quickEditJobs: Set<number>;
  /** Sync jobs whose end the person must be told (project_jobs.js). */
  syncNotify: Set<number>;
}
