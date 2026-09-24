/** Request schemas for the REST API (zod). The OpenAPI document is generated from these. */
import { z } from 'zod';

export const TraceIdParam = z.object({ id: z.string().regex(/^[a-f0-9]{16}$/).describe('Trace id (16 hex characters)') });
export const RouteIdParam = z.object({ id: z.string().min(1).max(200).describe('Route id') });

export const SamplesQuery = z.object({
  max: z.coerce.number().int().min(100).max(20000).optional().default(4000).describe('Maximum number of min/max bins'),
});

export const UploadQuery = z.object({
  launch_m: z.coerce.number().min(0).max(50000).optional().describe('Launch cable length in meters (overrides detection)'),
  name: z.string().max(120).optional().describe('File name for application/octet-stream uploads'),
});

export const RoutesQuery = z.object({ q: z.string().max(120).optional().describe('Filter text') });

export const FindRouteBody = z
  .object({
    cable_id: z.string().max(80).optional(),
    fiber_id: z.string().max(80).optional(),
    location_a: z.string().max(120).optional(),
    location_b: z.string().max(120).optional(),
    text: z.string().max(200).optional(),
  })
  .strict();

export const LocateBody = z
  .object({
    trace_id: z.string().regex(/^[a-f0-9]{16}$/),
    route_id: z.string().min(1).max(200),
    event_id: z.string().max(40).optional().describe('Event id, or "end"'),
    display_m: z.number().min(0).max(400000).optional().describe('OTDR display distance in meters'),
    direction: z.enum(['A', 'B']).optional(),
    launch_m: z.number().min(0).max(50000).optional(),
    helix_factor_pct: z.number().min(0).max(5).optional(),
    calibrate: z.enum(['auto', 'off']).optional(),
  })
  .strict();

export const LocateFaultBody = z
  .object({
    trace_id: z.string().regex(/^[a-f0-9]{16}$/),
    route_id: z.string().min(1).max(200).optional(),
  })
  .strict();

export const AskJsonBody = z
  .object({
    trace_id: z.string().regex(/^[a-f0-9]{16}$/),
    note: z.string().max(4000).optional().default(''),
    route_id: z.string().min(1).max(200).optional(),
  })
  .strict();

export const DriveFilesQuery = z
  .object({
    folder: z.string().min(1).max(2048).optional().describe('Drive folder id or link (default: the configured folders)'),
    q: z.string().min(1).max(80).optional().describe('Name search inside the configured folders'),
    page: z.string().min(1).max(2048).optional().describe('next_page from the previous listing'),
  })
  .strict();

export const DriveImportBody = z
  .object({
    file: z.string().min(1).max(2048).describe('Drive file id, drive:<id>, or a drive.google.com link to a .sor file'),
    launch_m: z.number().min(0).max(50000).optional().describe('Launch cable length in meters (overrides detection)'),
  })
  .strict();

export const ErrorBody = z.object({
  error: z.object({ code: z.string(), message: z.string(), request_id: z.string(), issues: z.array(z.object({ path: z.string(), message: z.string() })).optional() }),
});
