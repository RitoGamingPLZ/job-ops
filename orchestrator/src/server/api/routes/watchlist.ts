import {
  badRequest,
  forbidden,
  serviceUnavailable,
  toAppError,
  unprocessableEntity,
} from "@infra/errors";
import { asyncRoute, fail, ok } from "@infra/http";
import { isSystemAdmin } from "@infra/request-context";
import { resolveWatchlistSourceGroups } from "@server/config/watchlist-groups";
import * as companyRatingsRepo from "@server/repositories/company-ratings";
import * as watchlistRepo from "@server/repositories/watchlist";
import { getWatchSourceLimit } from "@server/services/watch-source-limit";
import { getWatchlistSourceAdapter } from "@server/watchlist/adapters";
import {
  getCurrentWatchlistResults,
  getWatchlistSelectedSourceById,
  getWatchlistSourceTypeDescriptors,
  hydrateWatchlistSelectedSources,
  withWatchlistSourceTimeout,
} from "@server/watchlist/results";
import {
  listMergedWatchlistCatalogSources,
  persistCustomSelectionToSharedSources,
  resolveAdapterTypeForSelection,
  scanAndStoreWatchlistSource,
} from "@server/watchlist/shared-sources";
import {
  MAX_WATCHLIST_SOURCES,
  type WatchlistResultsResponse,
  type WatchlistSource,
} from "@shared/types";
import { type Request, type Response, Router } from "express";
import { z } from "zod";

export const watchlistRouter = Router();

const watchlistStateParamsSchema = z.object({
  source: z.string().trim().min(1).max(120),
  sourceJobId: z.string().trim().min(1).max(500),
});

// Without `refresh` the last stored outcome of each source is returned and only never-checked
// sources are fetched. `refresh` re-checks every source, or just the listed `sourceIds`.
const watchlistResultsSchema = z.object({
  refresh: z.boolean().optional(),
  sourceIds: z.array(z.string().trim().min(1).max(500)).max(MAX_WATCHLIST_SOURCES).optional(),
});

const watchlistCheckSchema = z.object({
  checks: z
    .array(
      z.object({
        source: z.string().trim().min(1).max(120),
        sourceJobIds: z.array(z.string().trim().min(1).max(500)).max(200),
      }),
    )
    .max(MAX_WATCHLIST_SOURCES),
});

const updateWatchlistSelectionsSchema = z.object({
  selections: z
    .array(
      z.object({
        catalogSourceId: z.string().trim().min(1).max(500).nullable().optional(),
        sourceType: z.string().trim().min(1).max(120),
        label: z.string().trim().min(1).max(200).nullable().optional(),
        careersUrl: z.string().trim().url().max(2000),
        description: z.string().trim().max(500).nullable().optional(),
      }),
    )
    .max(MAX_WATCHLIST_SOURCES),
});

const scanWatchlistSourceSchema = z.object({
  careersUrl: z.string().trim().url().max(2000),
  name: z.string().trim().max(200).nullable().optional(),
  description: z.string().trim().max(500).nullable().optional(),
  sourceType: z.string().trim().min(1).max(120).nullable().optional(),
  forceRefresh: z.boolean().optional(),
});

const watchlistSourceJobSchema = z.object({
  selectedSourceId: z.string().trim().min(1).max(500),
  jobRef: z.string().trim().min(1).max(3000),
});

const watchlistSourceBrandingSchema = z.object({
  selectedSourceId: z.string().trim().min(1).max(500).nullable().optional(),
  sourceType: z.string().trim().min(1).max(120),
  careersUrl: z.string().trim().url().max(2000),
});

const companyRatingSchema = z.object({
  label: z.string().trim().min(1).max(200),
  wlb: z.number().min(0).max(10).nullable(),
  salary: z.number().min(0).max(10).nullable(),
  source: z.string().trim().min(1).max(60).optional(),
  sourceUrl: z.string().trim().url().max(2000).nullish(),
});

async function getWatchlistSourcesPayload(
  catalogSources: WatchlistSource[],
  selectedSources: Awaited<ReturnType<typeof watchlistRepo.listWatchlistSelectedSources>>,
) {
  return {
    sourceLimit: (await getWatchSourceLimit()).limit,
    catalogSources: await companyRatingsRepo.withCompanyRatings(catalogSources),
    groups: resolveWatchlistSourceGroups(catalogSources),
    selectedSources: hydrateWatchlistSelectedSources(selectedSources),
    availableSourceTypes: getWatchlistSourceTypeDescriptors(),
  };
}

watchlistRouter.get(
  "/states",
  asyncRoute(async (_req: Request, res: Response) => {
    ok(res, { states: await watchlistRepo.listWatchlistJobStates() });
  }),
);

watchlistRouter.get(
  "/sources",
  asyncRoute(async (_req: Request, res: Response) => {
    const [catalogSources, selectedSources] = await Promise.all([
      listMergedWatchlistCatalogSources(),
      watchlistRepo.listWatchlistSelectedSources(),
    ]);

    ok(res, await getWatchlistSourcesPayload(catalogSources, selectedSources));
  }),
);

watchlistRouter.post(
  "/sources/scan",
  asyncRoute(async (req: Request, res: Response) => {
    const parsedBody = scanWatchlistSourceSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return fail(
        res,
        badRequest("Invalid watchlist source scan payload", parsedBody.error.flatten()),
      );
    }

    try {
      ok(res, await scanAndStoreWatchlistSource(parsedBody.data));
    } catch (error) {
      const unavailable =
        error instanceof Error &&
        (error.name === "TimeoutError" ||
          error.name === "AbortError" ||
          /\b(timed?\s*out|aborted)\b/i.test(error.message));
      fail(
        res,
        unavailable
          ? serviceUnavailable("Source scan request timed out or was aborted")
          : toAppError(error),
      );
    }
  }),
);

/**
 * PUT /api/watchlist/company-ratings - Set one company's 0-10 WLB and salary rating.
 * Ratings are shared across tenants, so only a system admin can change them.
 */
watchlistRouter.put(
  "/company-ratings",
  asyncRoute(async (req: Request, res: Response) => {
    if (!isSystemAdmin()) {
      return fail(res, forbidden("System admin access is required"));
    }
    const parsedBody = companyRatingSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return fail(res, badRequest("Invalid company rating", parsedBody.error.flatten()));
    }

    ok(res, { rating: await companyRatingsRepo.upsertCompanyRating(parsedBody.data) });
  }),
);

watchlistRouter.post(
  "/results",
  asyncRoute(async (req: Request, res: Response) => {
    const parsedBody = watchlistResultsSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return fail(res, badRequest("Invalid watchlist results payload", parsedBody.error.flatten()));
    }

    ok(res, (await getCurrentWatchlistResults(parsedBody.data)) satisfies WatchlistResultsResponse);
  }),
);

watchlistRouter.post(
  "/job-details",
  asyncRoute(async (req: Request, res: Response) => {
    const parsedBody = watchlistSourceJobSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return fail(
        res,
        badRequest("Invalid watchlist job details payload", parsedBody.error.flatten()),
      );
    }

    try {
      const source = await getWatchlistSelectedSourceById(parsedBody.data.selectedSourceId);
      const adapter = getWatchlistSourceAdapter(source.sourceType);
      if (!adapter) {
        return fail(
          res,
          unprocessableEntity("Unsupported watchlist source type", {
            sourceType: source.sourceType,
          }),
        );
      }
      ok(
        res,
        await withWatchlistSourceTimeout((signal) =>
          adapter.fetchJobDetails({
            source,
            jobRef: parsedBody.data.jobRef,
            signal,
          }),
        ),
      );
    } catch (error) {
      fail(res, toAppError(error));
    }
  }),
);

watchlistRouter.post(
  "/import-draft",
  asyncRoute(async (req: Request, res: Response) => {
    const parsedBody = watchlistSourceJobSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return fail(res, badRequest("Invalid watchlist import payload", parsedBody.error.flatten()));
    }

    try {
      const source = await getWatchlistSelectedSourceById(parsedBody.data.selectedSourceId);
      const adapter = getWatchlistSourceAdapter(source.sourceType);
      if (!adapter) {
        return fail(
          res,
          unprocessableEntity("Unsupported watchlist source type", {
            sourceType: source.sourceType,
          }),
        );
      }
      const result = await withWatchlistSourceTimeout((signal) =>
        adapter.prepareImportDraft({
          source,
          jobRef: parsedBody.data.jobRef,
          signal,
        }),
      );

      ok(res, {
        ...result,
        sourceType: source.sourceType,
        catalogSourceId: source.catalogSourceId,
        careersUrl: source.careersUrl,
      });
    } catch (error) {
      fail(res, toAppError(error));
    }
  }),
);

watchlistRouter.post(
  "/source-branding",
  asyncRoute(async (req: Request, res: Response) => {
    const parsedBody = watchlistSourceBrandingSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return fail(
        res,
        badRequest("Invalid watchlist source branding payload", parsedBody.error.flatten()),
      );
    }

    try {
      const selectedSource = parsedBody.data.selectedSourceId
        ? await getWatchlistSelectedSourceById(parsedBody.data.selectedSourceId)
        : null;
      const source = selectedSource ?? {
        sourceType: parsedBody.data.sourceType,
        careersUrl: parsedBody.data.careersUrl,
      };
      const adapter = getWatchlistSourceAdapter(source.sourceType);
      const fetchBranding = adapter?.fetchBranding;
      if (!fetchBranding) {
        return fail(
          res,
          unprocessableEntity("Watchlist source branding is not supported", {
            sourceType: source.sourceType,
          }),
        );
      }

      ok(
        res,
        await withWatchlistSourceTimeout((signal) =>
          fetchBranding({
            source,
            signal,
          }),
        ),
      );
    } catch (error) {
      fail(res, toAppError(error));
    }
  }),
);

watchlistRouter.post(
  "/checks",
  asyncRoute(async (req: Request, res: Response) => {
    const parsedBody = watchlistCheckSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return fail(res, badRequest("Invalid watchlist check payload", parsedBody.error.flatten()));
    }

    ok(res, await watchlistRepo.recordWatchlistCheck(parsedBody.data));
  }),
);

watchlistRouter.put(
  "/sources",
  asyncRoute(async (req: Request, res: Response) => {
    const parsedBody = updateWatchlistSelectionsSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return fail(
        res,
        badRequest("Invalid watchlist source selections", parsedBody.error.flatten()),
      );
    }

    const catalogSources = await listMergedWatchlistCatalogSources();
    const catalogSourcesById = new Map(catalogSources.map((source) => [source.id, source]));
    const normalizedSelections = [];
    const customSharedToPersist: Array<{
      sourceType: string;
      label: string;
      careersUrl: string;
      description?: string | null;
    }> = [];
    const seenUrls = new Set<string>();

    for (const selection of parsedBody.data.selections) {
      const normalizedUrl = selection.careersUrl.trim();
      if (seenUrls.has(normalizedUrl)) {
        return fail(
          res,
          unprocessableEntity("Duplicate watchlist URLs are not allowed", {
            careersUrl: normalizedUrl,
          }),
        );
      }
      seenUrls.add(normalizedUrl);

      if (selection.catalogSourceId) {
        const catalogSource = catalogSourcesById.get(selection.catalogSourceId);
        if (!catalogSource) {
          return fail(
            res,
            unprocessableEntity("Selected watchlist source was not found", {
              catalogSourceId: selection.catalogSourceId,
            }),
          );
        }

        const matchesCanonical = catalogSource.careersUrl === normalizedUrl;
        const matchesSuggested =
          Boolean(catalogSource.suggestedFilterUrl) &&
          catalogSource.suggestedFilterUrl === normalizedUrl;
        if (!matchesCanonical && !matchesSuggested) {
          return fail(
            res,
            unprocessableEntity("Selected watchlist source URL does not match the catalog", {
              catalogSourceId: selection.catalogSourceId,
              careersUrl: normalizedUrl,
            }),
          );
        }

        normalizedSelections.push({
          catalogSourceId: catalogSource.id,
          sourceType: catalogSource.sourceType,
          label: catalogSource.label,
          careersUrl: normalizedUrl,
          description: selection.description?.trim() || catalogSource.description || "",
        });
        continue;
      }

      const resolvedType = resolveAdapterTypeForSelection(selection.sourceType, normalizedUrl);
      const adapter = getWatchlistSourceAdapter(resolvedType);
      if (!adapter) {
        return fail(
          res,
          unprocessableEntity("Unsupported watchlist source type", {
            sourceType: resolvedType,
          }),
        );
      }
      if (!adapter.descriptor.supportsCustomSource) {
        return fail(
          res,
          unprocessableEntity("Custom sources are not supported for this source type", {
            sourceType: resolvedType,
          }),
        );
      }

      try {
        const normalized = await adapter.normalizeCustomSelection({
          label: selection.label,
          careersUrl: normalizedUrl,
        });
        const description = selection.description?.trim() ?? "";
        normalizedSelections.push({
          catalogSourceId: null,
          sourceType: resolvedType,
          label: normalized.label,
          careersUrl: normalized.careersUrl,
          description,
        });
        customSharedToPersist.push({
          sourceType: resolvedType,
          label: normalized.label,
          careersUrl: normalized.careersUrl,
          description,
        });
      } catch (error) {
        return fail(
          res,
          unprocessableEntity(
            `${adapter.descriptor.invalidUrlMessage}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            { careersUrl: normalizedUrl },
          ),
        );
      }
    }

    // A list already over the limit (after a downgrade) can still be trimmed or reordered.
    const { limit, planLabel } = await getWatchSourceLimit();
    if (normalizedSelections.length > limit) {
      const watched = new Set(
        (await watchlistRepo.listWatchlistSelectedSources()).map((source) => source.careersUrl),
      );
      if (normalizedSelections.some((selection) => !watched.has(selection.careersUrl))) {
        return fail(
          res,
          unprocessableEntity(
            `Your ${planLabel ?? "current"} plan can watch up to ${limit} companies. Remove some or upgrade your plan.`,
            { limit },
          ),
        );
      }
    }

    const selectedSources = await watchlistRepo.replaceWatchlistSelectedSources({
      selections: normalizedSelections,
    });

    for (const customSelection of customSharedToPersist) {
      persistCustomSelectionToSharedSources(customSelection);
    }

    ok(
      res,
      await getWatchlistSourcesPayload(await listMergedWatchlistCatalogSources(), selectedSources),
    );
  }),
);

watchlistRouter.put(
  "/states/:source/:sourceJobId",
  asyncRoute(async (req: Request, res: Response) => {
    const parsedParams = watchlistStateParamsSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return fail(
        res,
        badRequest("Invalid watchlist state parameters", parsedParams.error.flatten()),
      );
    }

    const state = await watchlistRepo.setWatchlistJobState({
      ...parsedParams.data,
      state: "ignored",
    });

    ok(res, { state });
  }),
);

watchlistRouter.delete(
  "/states/:source/:sourceJobId",
  asyncRoute(async (req: Request, res: Response) => {
    const parsedParams = watchlistStateParamsSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return fail(
        res,
        badRequest("Invalid watchlist state parameters", parsedParams.error.flatten()),
      );
    }

    await watchlistRepo.clearWatchlistJobState(parsedParams.data);
    ok(res, { cleared: true });
  }),
);
