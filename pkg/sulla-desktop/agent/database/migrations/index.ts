// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { up as up_0102, down as down_0102 } from './0102_keep_wait_evidence_in_lane';
import { up as up_0103, down as down_0103 } from './0103_add_agent_job_project_tasks';
import { up as up_0104, down as down_0104 } from './0104_add_agent_job_ui_state';
import { up as up_0105, down as down_0105 } from './0105_expand_agent_definitions';
import { up as up_0137, down as down_0137 } from './0137_agent_model_slots';
import { up as up_0146, down as down_0146 } from './0146_parked_agent_jobs';
import { up as up_0147, down as down_0147 } from './0147_orphaned_child_notices';
import { up as up_0148, down as down_0148 } from './0148_agent_job_stop_attribution';
import { up as up_0149, down as down_0149 } from './0149_agent_task_waits';
import { up as up_0150, down as down_0150 } from './0150_create_agent_inbox';
import { up as up_0151, down as down_0151 } from './0151_agent_task_reopen_foundation';
import { up as up_0152, down as down_0152 } from './0152_create_agent_stranded_episodes';
import { up as up_0154, down as down_0154 } from './0154_create_agent_job_review_items';
import { up as up_0155, down as down_0155 } from './0155_normalize_agent_job_tasks';
import { up as up_0156, down as down_0156 } from './0156_prune_database_retention_tables';
import { up as up_0157, down as down_0157 } from './0157_index_agent_job_messages_job_task';
import { up as up_0158, down as down_0158 } from './0158_index_agent_job_polling';
import { up as up_0159, down as down_0159 } from './0159_index_agent_job_retention';
import { up as up_0160, down as down_0160 } from './0160_correct_database_retention_rules';
import { up as up_0161, down as down_0161 } from './0161_add_org_agent_inbox_kind';
import { up as up_0162, down as down_0162 } from './0162_create_org_messaging_state';
import { up as up_0163, down as down_0163 } from './0163_org_messaging_failures_and_contact_prompts';
import { up as up_0164, down as down_0164 } from './0164_org_scoped_messaging_outbox';
import { up as up_0165, down as down_0165 } from './0165_create_channel_bindings';
import { up as up_0167, down as down_0167 } from './0167_scoped_relay_receipts';
import { up as up_0168, down as down_0168 } from './0168_scoped_terminal_delivery';
import { up as up_0169, down as down_0169 } from './0169_scoped_history_delivery';
import { up as up_0170, down as down_0170 } from './0170_episode_checkin_supersede';
import { up as up_0171, down as down_0171 } from './0171_agent_job_heartbeats';
import { up as up_0172, down as down_0172 } from './0172_agent_awareness_setting';
import { up as up_0173, down as down_0173 } from './0173_agent_job_message_kinds';
import { up as up_0174, down as down_0174 } from './0174_builtin_agent_identities';
import { up as up_0175, down as down_0175 } from './0175_decision_chat_card_outbox';
import { up as up_0177, down as down_0177 } from './0177_chat_heartbeats';
import { up as up_0176, down as down_0176 } from './0176_subject_memory_item_retire';
import { up as up_0178, down as down_0178 } from './0178_retire_thread_prefix_duplicate_messages';
import { up as up_0179, down as down_0179 } from './0179_agent_job_live_parent_read_indexes';
import { up as up_0185, down as down_0185 } from './0185_agent_task_wait_claim_leases';
import { up as up_0190, down as down_0190 } from './0190_create_consumed_input_registry';
import { up as up_0193, down as down_0193 } from './0193_create_multi_domain_observation_storage';
import { up as up_0194, down as down_0194 } from './0194_create_memory_writer_inbox';
import { up as up_0195, down as down_0195 } from './0195_create_provider_cli_cache_leases';
import { up as up_0196, down as down_0196 } from './0196_provider_cli_cache_lease_owners';
import { up as up_0197, down as down_0197 } from './0197_repair_reopened_chat_message_times';
import { up as up_0198, down as down_0198 } from './0198_create_v7_domain_migration_ledger';
import { up as up_0199, down as down_0199 } from './0199_memory_writer_inbox_postpone_count';
import { RequeueParkedMemoryWriterThreads } from './0200_requeue_parked_memory_writer_threads';
import { AgentTranscriptScopedSearchIndexes } from './0201_agent_transcript_scoped_search_indexes';
import { RepairReopenedChatMessageTimes } from './0202_repair_reopened_chat_message_times_round2';
import { up as up_0166, down as down_0166 } from './0166_agent_job_custody';
import { up as up_0106, down as down_0106 } from './0106_create_chat_artifacts';
import { up as up_0107, down as down_0107 } from './0107_create_work_file_claims';
import { up as up_0108, down as down_0108 } from './0108_create_agent_job_messages_and_checkins';
import { up as up_0109, down as down_0109 } from './0109_create_agent_tab_contracts';
import { up as up_0110, down as down_0110 } from './0110_add_agent_directory_fields';
import { up as up_0111, down as down_0111 } from './0111_add_agent_routing';
import { up as up_0112, down as down_0112 } from './0112_add_project_assigned_agent';
import { up as up_0113, down as down_0113 } from './0113_bookmark_existing_artifacts';
import { up as up_0114, down as down_0114 } from './0114_unify_agent_tab_jobs';
import { up as up_0115, down as down_0115 } from './0115_create_skill_definitions';
import { up as up_0116, down as down_0116 } from './0116_create_marketplace_packages';
import { up as up_0117, down as down_0117 } from './0117_create_legacy_artifact_import_ledger';
import { up as up_0118, down as down_0118 } from './0118_add_workflow_container_runtime';
import { up as up_0119, down as down_0119 } from './0119_add_agent_run_location';
import { up as up_0098, down as down_0098 } from './0098_create_decisions';
import { up as up_0099, down as down_0099 } from './0099_create_browser_bookmarks';
import { up as up_0100, down as down_0100 } from './0100_create_reflex_engine';
import { up as up_0101, down as down_0101 } from './0101_add_project_dispatch_enabled';
import { up as up_0001, down as down_0001 } from './0001_create_migrations_and_seeders_table';
import { up as up_0002, down as down_0002 } from './0002_create_agent_awareness_table';
import { up as up_0008, down as down_0008 } from './0008_create_calendar_events_table';
import { up as up_0009, down as down_0009 } from './0009_add_status_to_calendar_events';
import { up as up_0010, down as down_0010 } from './0010_create_sections_and_categories_tables';
import { up as up_0011, down as down_0011 } from './0011_create_settings_table';
import { up as up_0012, down as down_0012 } from './0012_add_cast_column_to_sulla_settings';
import { up as up_0013, down as down_0013 } from './0013_create_integration_values_table';
import { up as up_0014, down as down_0014 } from './0014_add_is_default_to_integration_values';
import { up as up_0016, down as down_0016 } from './0016_create_oauth_tokens_table';
import { up as up_0017, down as down_0017 } from './0017_create_workflow_checkpoints_table';
import { up as up_0018, down as down_0018 } from './0018_create_workflow_pending_completions_table';
import { up as up_0019, down as down_0019 } from './0019_create_conversation_history_table';
import { up as up_0020, down as down_0020 } from './0020_create_claude_conversations_table';
import { up as up_0021, down as down_0021 } from './0021_create_claude_messages_table';
import { up as up_0022, down as down_0022 } from './0022_create_sync_queue_table';
import { up as up_0023, down as down_0023 } from './0023_create_workflows_table';
import { up as up_0024, down as down_0024 } from './0024_add_source_template_slug_to_workflows';
import { up as up_0025, down as down_0025 } from './0025_create_library_drafts_table';
import { up as up_0026, down as down_0026 } from './0026_create_workflow_executions_table';
import { up as up_0027, down as down_0027 } from './0027_create_audit_history_tables';
import { up as up_0028, down as down_0028 } from './0028_create_observations_table';
// NOTE: numbered 0037+ (not 0029-0032) to sit AFTER the CRM dynamic-schema
// migrations 0029-0036 that production has already executed. See commit message /
// docs/MIGRATION_NOTES.md §7 for the collision-resolution rationale.
import { up as up_0029, down as down_0029 } from './0029_create_knowledge_graph';
import { up as up_0037, down as down_0037 } from './0037_create_routine_stewardship_views';
import { up as up_0038, down as down_0038 } from './0038_create_routine_digest_views';
import { up as up_0039, down as down_0039 } from './0039_create_routine_promotion_candidates_view';
import { up as up_0040, down as down_0040 } from './0040_create_heartbeat_seen_issues_table';
import { up as up_0041, down as down_0041 } from './0041_add_trigram_index_to_observations';
import { up as up_0042, down as down_0042 } from './0042_create_rules_table';
import { up as up_0043, down as down_0043 } from './0043_create_agent_jobs_table';
import { up as up_0044, down as down_0044 } from './0044_create_work_items_tables';
import { up as up_0045, down as down_0045 } from './0045_bound_stale_routine_digest_failures';
import { up as up_0046, down as down_0046 } from './0046_create_heartbeat_run_audit_table';
import { up as up_0047, down as down_0047 } from './0047_add_work_task_actor';
import { up as up_0048, down as down_0048 } from './0048_create_system_prompt_sections_table';
import { up as up_0049, down as down_0049 } from './0049_create_system_prompt_section_edits_table';
import { up as up_0050, down as down_0050 } from './0050_create_identity_observations_table';
import { up as up_0051, down as down_0051 } from './0051_constrain_identity_observation_domains';
import { up as up_0052, down as down_0052 } from './0052_add_self_observation_fields';
import { up as up_0053, down as down_0053 } from './0053_allow_environment_identity_domain';
import { up as up_0054, down as down_0054 } from './0054_allow_projects_identity_domain';
import { up as up_0055, down as down_0055 } from './0055_add_system_and_content_hash_to_workflows';
import { up as up_0056, down as down_0056 } from './0056_fix_routine_scorecard_null_slug';
import { up as up_0057, down as down_0057 } from './0057_create_conversation_keywords_table';
import { up as up_0058, down as down_0058 } from './0058_add_hidden_to_conversation_history';
import { up as up_0059, down as down_0059 } from './0059_allow_skills_identity_domain';
import { up as up_0060, down as down_0060 } from './0060_add_skill_slug_to_identity_observations';
import { up as up_0061, down as down_0061 } from './0061_add_work_task_activity';
import { up as up_0062, down as down_0062 } from './0062_create_work_task_dispatches';
import { up as up_0063, down as down_0063 } from './0063_normalize_autonomous_task_ownership';
import { up as up_0064, down as down_0064 } from './0064_add_verification_dispatches';
import { up as up_0065, down as down_0065 } from './0065_create_work_task_waits';
import { up as up_0066, down as down_0066 } from './0066_create_work_task_recovery_attempts';
import { up as up_0067, down as down_0067 } from './0067_add_review_disposition_evidence';
import { up as up_0068, down as down_0068 } from './0068_create_lifecycle_capabilities';
import { up as up_0069, down as down_0069 } from './0069_create_work_lane_definitions';
import { up as up_0070, down as down_0070 } from './0070_create_lane_workflow_bindings';
import { up as up_0071, down as down_0071 } from './0071_scope_lane_workflow_executions';
import { up as up_0072, down as down_0072 } from './0072_create_work_task_planning_runs';
import { up as up_0074, down as down_0074 } from './0074_semantic_lane_runtime_helpers';
import { up as up_0075, down as down_0075 } from './0075_add_project_views_and_scheduling';
import { up as up_0076, down as down_0076 } from './0076_extend_work_task_dispatch_custody';
import { up as up_0077, down as down_0077 } from './0077_create_work_item_knowledge_links';
import { up as up_0078, down as down_0078 } from './0078_create_work_routine_slots';
import { up as up_0079, down as down_0079 } from './0079_create_work_task_artifact_custody';
import { up as up_0080, down as down_0080 } from './0080_settle_work_task_waits_on_replan';
import { up as up_0081, down as down_0081 } from './0081_add_workflow_execution_leases';
import { up as up_0082, down as down_0082 } from './0082_create_artifact_receipts';
import { up as up_0083, down as down_0083 } from './0083_create_work_task_dependencies';
import { up as up_0084, down as down_0084 } from './0084_activate_protected_review';
import { up as up_0085, down as down_0085 } from './0085_add_conveyor_metrics_indexes';
import { up as up_0086, down as down_0086 } from './0086_create_projects_domain_event_outbox';
import { up as up_0087, down as down_0087 } from './0087_create_project_pipeline_templates';
import { up as up_0088, down as down_0088 } from './0088_add_generation_to_artifact_receipts';
import { up as up_0089, down as down_0089 } from './0089_create_agent_definitions';
import { up as up_0090, down as down_0090 } from './0090_create_work_task_outcome_journal';
import { up as up_0091, down as down_0091 } from './0091_create_dispatcher_liveness';
import { up as up_0092, down as down_0092 } from './0092_allow_core_lane_bindings';
import { up as up_0093, down as down_0093 } from './0093_create_meterable_usage_ledger';
import { up as up_0094, down as down_0094 } from './0094_durable_agent_completion_delivery';
import { up as up_0095, down as down_0095 } from './0095_add_lane_human_approval';
import { up as up_0096, down as down_0096 } from './0096_unique_github_pr_mirrors';
import { up as up_0097, down as down_0097 } from './0097_add_trigram_index_to_identity_observations';
import { up as up_0120, down as down_0120 } from './0120_create_sulla_files';
import { up as up_0121, down as down_0121 } from './0121_default_agent_run_location_container';
import { up as up_0122, down as down_0122 } from './0122_register_chat_artifacts_in_files';
import { up as up_0123, down as down_0123 } from './0123_create_knowledge_projection_outbox';
import { up as up_0124, down as down_0124 } from './0124_scope_workflow_ownership';
import { up as up_0125, down as down_0125 } from './0125_retire_archived_workflow_executions';
import { up as up_0126, down as down_0126 } from './0126_settle_abandoned_workflow_launches';
import { up as up_0127, down as down_0127 } from './0127_create_conversation_messages';
import { up as up_0128, down as down_0128 } from './0128_conversation_message_kinds';
import { up as up_0129, down as down_0129 } from './0129_drop_system_area_native_sources';
import { up as up_0130, down as down_0130 } from './0130_use_case_file_index';
import { up as up_0131, down as down_0131 } from './0131_enable_pg_stat_statements';
import { up as up_0132, down as down_0132 } from './0132_stage_worker_agents_in_containers';
import { up as up_0133, down as down_0133 } from './0133_create_v7_subject_memory';
import { up as up_0134, down as down_0134 } from './0134_create_integration_packages';
import { up as up_0135, down as down_0135 } from './0135_seeded_subject_memory';
import { up as up_0136, down as down_0136 } from './0136_create_memory_packs';
import { up as up_0138, down as down_0138 } from './0138_trim_builtin_agent_environment_boilerplate';
import { up as up_0139, down as down_0139 } from './0139_conversation_history_actions';
import { up as up_0140, down as down_0140 } from './0140_conversation_history_sync_fields';
import { up as up_0141, down as down_0141 } from './0141_first_run_credentials';
import { up as up_0142, down as down_0142 } from './0142_create_desktop_audit';
import { up as up_0143, down as down_0143 } from './0143_agent_model_choice';
import { up as up_0144, down as down_0144 } from './0144_memory_sync_v1';

import { DecisionReadIndexes } from './0182_index_decision_reads';
import { up as up_0183, down as down_0183 } from './0183_agent_transcript_messages';
import { up as up_0184, down as down_0184 } from './0184_conversation_message_producer_id';
import { up as up_0186, down as down_0186 } from './0186_use_case_files_export_ledger';
import { up as up_0187, down as down_0187 } from './0187_bound_agent_transcript_storage';
import { ConversationBackendThreadIndex } from './0188_conversation_backend_thread_index';
import { up as up_0189, down as down_0189 } from './0189_consume_agent_task_waits';
import { AgentTranscriptEventRetentionIndex } from './0191_agent_transcript_event_retention_index';
import { ConversationHistoryReaderIndexes } from './0192_conversation_history_reader_indexes';
import { AgentTranscriptTelemetryIndexes } from './0203_agent_transcript_telemetry_indexes';
import { CreateTelemetryFrozenScopesMigration } from './0204_create_telemetry_frozen_scopes';
import { AddPinnedBrowserBookmarksMigration } from './0205_add_pinned_browser_bookmarks';
import { AddMarketplaceFilesSupportMigration } from './0206_add_marketplace_files_support';
import { AgentTaskAgentThreadSearchIndex } from './0207_agent_task_agent_thread_search_index';
import { up as up_0208, down as down_0208 } from './0208_heartbeat_history_tags';
import { AgentTranscriptStorageDeltasMigration } from './0208_agent_transcript_storage_deltas';
import { PartitionAgentTranscriptMessagesMigration } from './0211_partition_agent_transcript_messages';
import { HeartbeatQuotaPacingMigration } from './0210_heartbeat_quota_pacing';
import { RetireHeartbeatPromptSettingMigration } from './0211_retire_heartbeat_prompt_setting';
import { ClearUnownedHeartbeatModelPinMigration } from './0212_clear_unowned_heartbeat_model_pin';
import { up as up_0213, down as down_0213 } from './0213_add_agent_run_sandboxed';
import { ProviderUsageRecordsMigration } from './0220_provider_usage_records';
import { CreateAgentTurnFactsMigration } from './0221_create_agent_turn_facts';
import { CreateRunawayAlarmIncidentsMigration } from './0222_create_runaway_alarm_incidents';
import { ProviderUsageBackfillStateMigration } from './0223_provider_usage_backfill_state';
import { up as up_0224, down as down_0224 } from './0224_agent_job_detached_parent';
import { up as up_0225, down as down_0225 } from './0225_optional_domain_memory_provenance';
import { up as up_0226, down as down_0226 } from './0226_agent_job_task_sync_indexed';
import { ConversationBackendThreadLookupIndex } from './0227_conversation_backend_thread_lookup_index';
import { AgentTranscriptCliPromptSnapshotIndex } from './0228_agent_transcript_cli_prompt_snapshot_index';
import { RestartResumePendingChatTurnsMigration } from './0229_restart_resume_pending_chat_turns';
import { RemoteJobLinksAndInboxMigration } from './0230_remote_job_links_and_inbox';

export const migrationsRegistry = [
  { name: '0001_create_migrations_and_seeders_table', up: up_0001, down: down_0001 },
  { name: '0002_create_agent_awareness_table', up: up_0002, down: down_0002 },
  { name: '0008_create_calendar_events_table', up: up_0008, down: down_0008 },
  { name: '0009_add_status_to_calendar_events', up: up_0009, down: down_0009 },
  { name: '0010_create_sections_and_categories_tables', up: up_0010, down: down_0010 },
  { name: '0011_create_settings_table', up: up_0011, down: down_0011 },
  { name: '0012_add_cast_column_to_sulla_settings', up: up_0012, down: down_0012 },
  { name: '0013_create_integration_values_table', up: up_0013, down: down_0013 },
  { name: '0014_add_is_default_to_integration_values', up: up_0014, down: down_0014 },
  { name: '0016_create_oauth_tokens_table', up: up_0016, down: down_0016 },
  { name: '0017_create_workflow_checkpoints_table', up: up_0017, down: down_0017 },
  { name: '0018_create_workflow_pending_completions_table', up: up_0018, down: down_0018 },
  { name: '0019_create_conversation_history_table', up: up_0019, down: down_0019 },
  { name: '0020_create_claude_conversations_table', up: up_0020, down: down_0020 },
  { name: '0021_create_claude_messages_table', up: up_0021, down: down_0021 },
  { name: '0022_create_sync_queue_table', up: up_0022, down: down_0022 },
  { name: '0023_create_workflows_table', up: up_0023, down: down_0023 },
  { name: '0024_add_source_template_slug_to_workflows', up: up_0024, down: down_0024 },
  { name: '0025_create_library_drafts_table', up: up_0025, down: down_0025 },
  { name: '0026_create_workflow_executions_table', up: up_0026, down: down_0026 },
  { name: '0027_create_audit_history_tables', up: up_0027, down: down_0027 },
  { name: '0028_create_observations_table',   up: up_0028, down: down_0028 },
  { name: '0029_create_knowledge_graph',               up: up_0029, down: down_0029 },
  { name: '0037_create_routine_stewardship_views',          up: up_0037, down: down_0037 },
  { name: '0038_create_routine_digest_views',               up: up_0038, down: down_0038 },
  { name: '0039_create_routine_promotion_candidates_view',  up: up_0039, down: down_0039 },
  { name: '0040_create_heartbeat_seen_issues_table',        up: up_0040, down: down_0040 },
  { name: '0041_add_trigram_index_to_observations',         up: up_0041, down: down_0041 },
  { name: '0042_create_rules_table',                        up: up_0042, down: down_0042 },
  { name: '0043_create_agent_jobs_table',                   up: up_0043, down: down_0043 },
  { name: '0044_create_work_items_tables',                   up: up_0044, down: down_0044 },
  { name: '0045_bound_stale_routine_digest_failures',        up: up_0045, down: down_0045 },
  { name: '0046_create_heartbeat_run_audit_table',            up: up_0046, down: down_0046 },
  { name: '0047_add_work_task_actor',                          up: up_0047, down: down_0047 },
  { name: '0048_create_system_prompt_sections_table',          up: up_0048, down: down_0048 },
  { name: '0049_create_system_prompt_section_edits_table',      up: up_0049, down: down_0049 },
  { name: '0050_create_identity_observations_table',            up: up_0050, down: down_0050 },
  { name: '0051_constrain_identity_observation_domains',         up: up_0051, down: down_0051 },
  { name: '0052_add_self_observation_fields',                    up: up_0052, down: down_0052 },
  { name: '0053_allow_environment_identity_domain',              up: up_0053, down: down_0053 },
  { name: '0054_allow_projects_identity_domain',                 up: up_0054, down: down_0054 },
  { name: '0055_add_system_and_content_hash_to_workflows',       up: up_0055, down: down_0055 },
  { name: '0056_fix_routine_scorecard_null_slug',                 up: up_0056, down: down_0056 },
  { name: '0057_create_conversation_keywords_table',              up: up_0057, down: down_0057 },
  { name: '0058_add_hidden_to_conversation_history',               up: up_0058, down: down_0058 },
  { name: '0059_allow_skills_identity_domain',                    up: up_0059, down: down_0059 },
  { name: '0060_add_skill_slug_to_identity_observations',         up: up_0060, down: down_0060 },
  { name: '0061_add_work_task_activity',                           up: up_0061, down: down_0061 },
  { name: '0062_create_work_task_dispatches',                      up: up_0062, down: down_0062 },
  { name: '0063_normalize_autonomous_task_ownership',              up: up_0063, down: down_0063 },
  { name: '0064_add_verification_dispatches',                       up: up_0064, down: down_0064 },
  { name: '0065_create_work_task_waits',                            up: up_0065, down: down_0065 },
  { name: '0066_create_work_task_recovery_attempts',                up: up_0066, down: down_0066 },
  { name: '0067_add_review_disposition_evidence',                   up: up_0067, down: down_0067 },
  { name: '0068_create_lifecycle_capabilities',                    up: up_0068, down: down_0068 },
  { name: '0069_create_work_lane_definitions',                     up: up_0069, down: down_0069 },
  { name: '0070_create_lane_workflow_bindings',                    up: up_0070, down: down_0070 },
  { name: '0071_scope_lane_workflow_executions',                    up: up_0071, down: down_0071 },
  { name: '0072_create_work_task_planning_runs',                   up: up_0072, down: down_0072 },
  { name: '0074_semantic_lane_runtime_helpers',                    up: up_0074, down: down_0074 },
  { name: '0075_add_project_views_and_scheduling',                 up: up_0075, down: down_0075 },
  { name: '0076_extend_work_task_dispatch_custody',                up: up_0076, down: down_0076 },
  { name: '0077_create_work_item_knowledge_links',                 up: up_0077, down: down_0077 },
  { name: '0078_create_work_routine_slots',                        up: up_0078, down: down_0078 },
  { name: '0079_create_work_task_artifact_custody',                up: up_0079, down: down_0079 },
  { name: '0080_settle_work_task_waits_on_replan',                 up: up_0080, down: down_0080 },
  { name: '0081_add_workflow_execution_leases',                    up: up_0081, down: down_0081 },
  { name: '0082_create_artifact_receipts',                         up: up_0082, down: down_0082 },
  { name: '0083_create_work_task_dependencies',                    up: up_0083, down: down_0083 },
  { name: '0084_activate_protected_review',                        up: up_0084, down: down_0084 },
  { name: '0085_add_conveyor_metrics_indexes',                     up: up_0085, down: down_0085 },
  { name: '0086_create_projects_domain_event_outbox',              up: up_0086, down: down_0086 },
  { name: '0087_create_project_pipeline_templates',                 up: up_0087, down: down_0087 },
  { name: '0088_add_generation_to_artifact_receipts',                up: up_0088, down: down_0088 },
  { name: '0089_create_agent_definitions',                           up: up_0089, down: down_0089 },
  { name: '0090_create_work_task_outcome_journal',                  up: up_0090, down: down_0090 },
  { name: '0091_create_dispatcher_liveness',                         up: up_0091, down: down_0091 },
  { name: '0092_allow_core_lane_bindings',                           up: up_0092, down: down_0092 },
  { name: '0093_create_meterable_usage_ledger',                       up: up_0093, down: down_0093 },
  { name: '0094_durable_agent_completion_delivery',                   up: up_0094, down: down_0094 },
  { name: '0095_add_lane_human_approval',                              up: up_0095, down: down_0095 },
  { name: '0096_unique_github_pr_mirrors',                             up: up_0096, down: down_0096 },
  { name: '0097_add_trigram_index_to_identity_observations',          up: up_0097, down: down_0097 },
  { name: '0098_create_decisions', up: up_0098, down: down_0098 },
  { name: '0099_create_browser_bookmarks', up: up_0099, down: down_0099 },
  { name: '0100_create_reflex_engine', up: up_0100, down: down_0100 },
  { name: '0101_add_project_dispatch_enabled', up: up_0101, down: down_0101 },
  { name: '0102_keep_wait_evidence_in_lane', up: up_0102, down: down_0102 },
  { name: '0103_add_agent_job_project_tasks', up: up_0103, down: down_0103 },
  { name: '0104_add_agent_job_ui_state', up: up_0104, down: down_0104 },
  { name: '0105_expand_agent_definitions', up: up_0105, down: down_0105 },
  { name: '0106_create_chat_artifacts', up: up_0106, down: down_0106 },
  { name: '0107_create_work_file_claims', up: up_0107, down: down_0107 },
  { name: '0108_create_agent_job_messages_and_checkins', up: up_0108, down: down_0108 },
  { name: '0109_create_agent_tab_contracts', up: up_0109, down: down_0109 },
  { name: '0110_add_agent_directory_fields', up: up_0110, down: down_0110 },
  { name: '0111_add_agent_routing', up: up_0111, down: down_0111 },
  { name: '0112_add_project_assigned_agent', up: up_0112, down: down_0112 },
  { name: '0113_bookmark_existing_artifacts', up: up_0113, down: down_0113 },
  { name: '0114_unify_agent_tab_jobs', up: up_0114, down: down_0114 },
  { name: '0115_create_skill_definitions', up: up_0115, down: down_0115 },
  { name: '0116_create_marketplace_packages', up: up_0116, down: down_0116 },
  { name: '0117_create_legacy_artifact_import_ledger', up: up_0117, down: down_0117 },
  { name: '0118_add_workflow_container_runtime', up: up_0118, down: down_0118 },
  { name: '0119_add_agent_run_location', up: up_0119, down: down_0119 },
  { name: '0120_create_sulla_files', up: up_0120, down: down_0120 },
  { name: '0121_default_agent_run_location_container', up: up_0121, down: down_0121 },
  { name: '0122_register_chat_artifacts_in_files', up: up_0122, down: down_0122 },
  { name: '0123_create_knowledge_projection_outbox', up: up_0123, down: down_0123 },
  { name: '0124_scope_workflow_ownership', up: up_0124, down: down_0124 },
  { name: '0125_retire_archived_workflow_executions', up: up_0125, down: down_0125 },
  { name: '0126_settle_abandoned_workflow_launches', up: up_0126, down: down_0126 },
  { name: '0127_create_conversation_messages', up: up_0127, down: down_0127 },
  { name: '0128_conversation_message_kinds', up: up_0128, down: down_0128 },
  { name: '0129_drop_system_area_native_sources', up: up_0129, down: down_0129 },
  { name: '0130_use_case_file_index', up: up_0130, down: down_0130 },
  { name: '0131_enable_pg_stat_statements', up: up_0131, down: down_0131 },
  { name: '0132_stage_worker_agents_in_containers', up: up_0132, down: down_0132 },
  { name: '0133_create_v7_subject_memory', up: up_0133, down: down_0133 },
  { name: '0134_create_integration_packages', up: up_0134, down: down_0134 },
  { name: '0135_seeded_subject_memory', up: up_0135, down: down_0135 },
  { name: '0136_create_memory_packs', up: up_0136, down: down_0136 },
  { name: '0137_agent_model_slots', up: up_0137, down: down_0137 },
  { name: '0138_trim_builtin_agent_environment_boilerplate', up: up_0138, down: down_0138 },
  { name: '0139_conversation_history_actions', up: up_0139, down: down_0139 },
  { name: '0140_conversation_history_sync_fields', up: up_0140, down: down_0140 },
  { name: '0141_first_run_credentials', up: up_0141, down: down_0141 },
  { name: '0142_create_desktop_audit', up: up_0142, down: down_0142 },
  { name: '0143_agent_model_choice', up: up_0143, down: down_0143 },
  { name: '0144_memory_sync_v1', up: up_0144, down: down_0144 },
  { name: '0146_parked_agent_jobs', up: up_0146, down: down_0146 },
  { name: '0147_orphaned_child_notices', up: up_0147, down: down_0147 },
  { name: '0148_agent_job_stop_attribution', up: up_0148, down: down_0148 },
  { name: '0149_agent_task_waits', up: up_0149, down: down_0149 },
  { name: '0150_create_agent_inbox', up: up_0150, down: down_0150 },
  { name: '0151_agent_task_reopen_foundation', up: up_0151, down: down_0151 },
  { name: '0152_create_agent_stranded_episodes', up: up_0152, down: down_0152 },
  { name: '0154_create_agent_job_review_items', up: up_0154, down: down_0154 },
  { name: '0155_normalize_agent_job_tasks', up: up_0155, down: down_0155 },
  { name: '0156_prune_database_retention_tables', up: up_0156, down: down_0156 },
  { name: '0157_index_agent_job_messages_job_task', up: up_0157, down: down_0157 },
  { name: '0158_index_agent_job_polling', up: up_0158, down: down_0158 },
  { name: '0159_index_agent_job_retention', up: up_0159, down: down_0159 },
  { name: '0160_correct_database_retention_rules', up: up_0160, down: down_0160 },
  { name: '0161_add_org_agent_inbox_kind', up: up_0161, down: down_0161 },
  { name: '0162_create_org_messaging_state', up: up_0162, down: down_0162 },
  { name: '0163_org_messaging_failures_and_contact_prompts', up: up_0163, down: down_0163 },
  { name: '0164_org_scoped_messaging_outbox', up: up_0164, down: down_0164 },
  { name: '0165_create_channel_bindings', up: up_0165, down: down_0165 },
  { name: '0166_agent_job_custody', up: up_0166, down: down_0166 },
  { name: '0167_scoped_relay_receipts', up: up_0167, down: down_0167 },
  { name: '0168_scoped_terminal_delivery', up: up_0168, down: down_0168 },
  { name: '0169_scoped_history_delivery', up: up_0169, down: down_0169 },
  { name: '0170_episode_checkin_supersede', up: up_0170, down: down_0170 },
  { name: '0171_agent_job_heartbeats', up: up_0171, down: down_0171 },
  { name: '0172_agent_awareness_setting', up: up_0172, down: down_0172 },
  { name: '0173_agent_job_message_kinds', up: up_0173, down: down_0173 },
  { name: '0174_builtin_agent_identities', up: up_0174, down: down_0174 },
  { name: '0175_decision_chat_card_outbox', up: up_0175, down: down_0175 },
  { name: '0176_subject_memory_item_retire', up: up_0176, down: down_0176 },
  { name: '0177_chat_heartbeats', up: up_0177, down: down_0177 },
  { name: '0178_retire_thread_prefix_duplicate_messages', up: up_0178, down: down_0178 },
  { name: '0179_agent_job_live_parent_read_indexes', up: up_0179, down: down_0179 },
  { name: '0182_index_decision_reads', up: DecisionReadIndexes.up, down: DecisionReadIndexes.down, transactional: false },
  { name: '0183_agent_transcript_messages', up: up_0183, down: down_0183 },
  { name: '0184_conversation_message_producer_id', up: up_0184, down: down_0184 },
  { name: '0185_agent_task_wait_claim_leases', up: up_0185, down: down_0185 },
  { name: '0186_use_case_files_export_ledger', up: up_0186, down: down_0186 },
  { name: '0187_bound_agent_transcript_storage', up: up_0187, down: down_0187 },
  { name: '0188_conversation_backend_thread_index', up: ConversationBackendThreadIndex.up, down: ConversationBackendThreadIndex.down, transactional: false },
  { name: '0189_consume_agent_task_waits', up: up_0189, down: down_0189 },
  { name: '0190_create_consumed_input_registry', up: up_0190, down: down_0190 },
  { name: '0191_agent_transcript_event_retention_index', up: AgentTranscriptEventRetentionIndex.up, down: AgentTranscriptEventRetentionIndex.down, transactional: false },
  { name: '0192_conversation_history_reader_indexes', up: ConversationHistoryReaderIndexes.up, down: ConversationHistoryReaderIndexes.down, transactional: false },
  { name: '0193_create_multi_domain_observation_storage', up: up_0193, down: down_0193 },
  { name: '0194_create_memory_writer_inbox', up: up_0194, down: down_0194 },
  { name: '0195_create_provider_cli_cache_leases', up: up_0195, down: down_0195 },
  { name: '0196_provider_cli_cache_lease_owners', up: up_0196, down: down_0196 },
  { name: '0197_repair_reopened_chat_message_times', up: up_0197, down: down_0197 },
  { name: '0198_create_v7_domain_migration_ledger', up: up_0198, down: down_0198 },
  { name: '0199_memory_writer_inbox_postpone_count', up: up_0199, down: down_0199 },
  { name: '0200_requeue_parked_memory_writer_threads', up: RequeueParkedMemoryWriterThreads.up, down: RequeueParkedMemoryWriterThreads.down },
  { name: '0201_agent_transcript_scoped_search_indexes', up: AgentTranscriptScopedSearchIndexes.up, down: AgentTranscriptScopedSearchIndexes.down, transactional: false },
  { name: '0202_repair_reopened_chat_message_times_round2', up: RepairReopenedChatMessageTimes.up, down: RepairReopenedChatMessageTimes.down },
  { name: '0203_agent_transcript_telemetry_indexes', up: AgentTranscriptTelemetryIndexes.up, down: AgentTranscriptTelemetryIndexes.down, transactional: false },
  { name: '0204_create_telemetry_frozen_scopes', up: CreateTelemetryFrozenScopesMigration.up, down: CreateTelemetryFrozenScopesMigration.down },
  { name: '0205_add_pinned_browser_bookmarks', up: AddPinnedBrowserBookmarksMigration.up, down: AddPinnedBrowserBookmarksMigration.down },
  { name: '0206_add_marketplace_files_support', up: AddMarketplaceFilesSupportMigration.up, down: AddMarketplaceFilesSupportMigration.down },
  { name: '0207_agent_task_agent_thread_search_index', up: AgentTaskAgentThreadSearchIndex.up, down: AgentTaskAgentThreadSearchIndex.down, transactional: false },
  { name: '0208_heartbeat_history_tags', up: up_0208, down: down_0208 },
  { name: '0208_agent_transcript_storage_deltas', up: AgentTranscriptStorageDeltasMigration.up, down: AgentTranscriptStorageDeltasMigration.down },
  { name: '0210_heartbeat_quota_pacing', up: HeartbeatQuotaPacingMigration.up, down: HeartbeatQuotaPacingMigration.down },
  { name: '0211_retire_heartbeat_prompt_setting', up: RetireHeartbeatPromptSettingMigration.up, down: RetireHeartbeatPromptSettingMigration.down },
  { name: '0212_clear_unowned_heartbeat_model_pin', up: ClearUnownedHeartbeatModelPinMigration.up, down: ClearUnownedHeartbeatModelPinMigration.down },
  { name: '0213_add_agent_run_sandboxed', up: up_0213, down: down_0213 },
  { name: '0220_provider_usage_records', up: ProviderUsageRecordsMigration.up, down: ProviderUsageRecordsMigration.down },
  { name: '0221_create_agent_turn_facts', up: CreateAgentTurnFactsMigration.up, down: CreateAgentTurnFactsMigration.down },
  { name: '0222_create_runaway_alarm_incidents', up: CreateRunawayAlarmIncidentsMigration.up, down: CreateRunawayAlarmIncidentsMigration.down },
  { name: '0223_provider_usage_backfill_state', up: ProviderUsageBackfillStateMigration.up, down: ProviderUsageBackfillStateMigration.down },
  { name: '0211_partition_agent_transcript_messages', up: PartitionAgentTranscriptMessagesMigration.up, down: PartitionAgentTranscriptMessagesMigration.down, transactional: false },
  { name: '0224_agent_job_detached_parent', up: up_0224, down: down_0224 },
  { name: '0225_optional_domain_memory_provenance', up: up_0225, down: down_0225 },
  { name: '0226_agent_job_task_sync_indexed', up: up_0226, down: down_0226 },
  { name: '0227_conversation_backend_thread_lookup_index', up: ConversationBackendThreadLookupIndex.up, down: ConversationBackendThreadLookupIndex.down, transactional: false },
  { name: '0228_agent_transcript_cli_prompt_snapshot_index', up: AgentTranscriptCliPromptSnapshotIndex.up, down: AgentTranscriptCliPromptSnapshotIndex.down, transactional: false },
  { name: '0229_restart_resume_pending_chat_turns', up: RestartResumePendingChatTurnsMigration.up, down: RestartResumePendingChatTurnsMigration.down },
  { name: '0230_remote_job_links_and_inbox', up: RemoteJobLinksAndInboxMigration.up, down: RemoteJobLinksAndInboxMigration.down },
] as const;
