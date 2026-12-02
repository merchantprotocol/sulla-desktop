-- SPDX-License-Identifier: GPL-2.0-or-later
-- Exact SQL replay of HumanDecisionRepository.listRecent() at the baseline head.
SELECT record FROM human_decisions
  ORDER BY (status IN ('pending', 'deferred')) DESC, updated_at DESC LIMIT 500;
