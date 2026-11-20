import type { EffortLevel, OutputFormat, PlannerToolId, ProviderId } from '../schemas/enums.js';

/** How a headless run answers a seat that goes down; unset defers to the seat's declared fallback. */
export const SEAT_DOWN_POLICIES = ['halt', 'switch'] as const;

export type SeatDownPolicy = (typeof SEAT_DOWN_POLICIES)[number];

export interface WorkflowOpts {
  model?: string;
  provider?: ProviderId;
  planner?: PlannerToolId;
  plannerModel?: string;
  plannerCommand?: string;
  plannerApiBase?: string;
  plannerApiKeyEnv?: string;
  plannerArgs?: string[];
  plannerOutputFormat?: OutputFormat;
  plannerContextLength?: number;
  implementer?: ProviderId;
  implementerModel?: string;
  implementerCommand?: string;
  implementerApiBase?: string;
  implementerApiKeyEnv?: string;
  implementerArgs?: string[];
  implementerOutputFormat?: OutputFormat;
  implementerContextLength?: number;
  reviewer?: PlannerToolId;
  reviewerModel?: string;
  reviewerCommand?: string;
  reviewerApiBase?: string;
  reviewerApiKeyEnv?: string;
  reviewerArgs?: string[];
  reviewerOutputFormat?: OutputFormat;
  reviewerContextLength?: number;
  project?: string;
  fullscreen?: boolean;
  mouse?: boolean;
  hover?: boolean;
  plannerEffort?: EffortLevel;
  reviewerEffort?: EffortLevel;
  allowHooks?: boolean;
  allowRepoRunners?: boolean;
  allowUnverifiedAuth?: boolean;
  allowProtectedWrites?: boolean;
  json?: boolean;
  plain?: boolean;
  skills?: string[];
  onSeatDown?: SeatDownPolicy;
}
