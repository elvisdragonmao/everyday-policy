-- Up Migration

-- pg_search computes BM25 term statistics per index segment, so the same rows split into a
-- different set of segments score differently: a parallel REINDEX of identical data changed
-- pipeline relate's scores and about 3% of its top-10 links. One segment gives one global set of
-- statistics and a reproducible build. Inserts after the build add segments again (and rows
-- from rolled-back transactions stay in the statistics), so pipeline relate and the link evals
-- rebuild the index before scoring (pipeline.relate.rebuild_bm25_index).
ALTER INDEX chunk_search SET (target_segment_count = 1);
REINDEX INDEX chunk_search;

-- Down Migration

ALTER INDEX chunk_search RESET (target_segment_count);
REINDEX INDEX chunk_search;
