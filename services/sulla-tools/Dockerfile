FROM node:22-alpine
WORKDIR /app
COPY services/sulla-tools/package.json ./services/sulla-tools/package.json
COPY vendor/sulla-core/sulla-foundation-0.1.1-7d4a6dd.tgz ./vendor/sulla-core/sulla-foundation-0.1.1-7d4a6dd.tgz
RUN corepack prepare yarn@1.22.22 --activate \
  && cd services/sulla-tools \
  && yarn install --production --ignore-scripts --non-interactive \
  && yarn cache clean \
  && ln -s services/sulla-tools/node_modules /app/node_modules \
  && test -f /app/node_modules/@sulla/foundation/dist/index.js
COPY services/sulla-tools/src ./services/sulla-tools/src
COPY pkg/sulla-desktop/agent ./pkg/sulla-desktop/agent
COPY packages/runtime-protocol/src ./packages/runtime-protocol/src
COPY packages/relay-protocol/src ./packages/relay-protocol/src
COPY pkg/sulla-desktop/runtime ./pkg/sulla-desktop/runtime
COPY pkg/sulla-desktop/vault-broker ./pkg/sulla-desktop/vault-broker
COPY pkg/sulla-desktop/utils ./pkg/sulla-desktop/utils
# The catalog import check loads model discovery, which uses the Vault relay's Sulla Cloud host constant.
COPY services/sulla-vault/src/sullaCloudRelay.ts ./services/sulla-vault/src/sullaCloudRelay.ts
# IntegrationService (loaded by the catalog) recognizes human website-login handles with this
# dependency-free helper shared with the Vault authority.
COPY services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.ts ./services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.ts
# The settings model the catalog loads imports the primary color tokens (dependency-free).
COPY pkg/sulla-desktop/config/primaryColor.ts ./pkg/sulla-desktop/config/primaryColor.ts
# Agent job recovery loads dependency-free shared contracts/helpers and workflow-engine code.
# Copy their source directories so the image stays aligned as the graph grows; Electron main/ stays out.
COPY pkg/sulla-desktop/shared ./pkg/sulla-desktop/shared
COPY packages/workflow-engine/src ./packages/workflow-engine/src
# Preserve the root ESM package boundary for TypeScript imported from pkg/.
# Without it, tsx loads those modules as CommonJS and named imports fail.
COPY package.json ./package.json
# First-run credentials only exist in Electron's main process. Agent modules
# also run in this container, so give their guarded lookups an inert authority
# instead of copying the Electron-only store (and its entire main-process graph).
COPY services/sulla-tools/src/pendingCredentials.container.ts ./pkg/sulla-desktop/main/firstRun/pendingCredentials.ts
# The training-logs preference reads Electron's settings.json through one module; give the
# container an inert source (training logs stay off) instead of the main-process settings graph.
COPY services/sulla-tools/src/trainingLogsSettingsSource.container.ts ./pkg/sulla-desktop/agent/services/trainingLogs/EngineTrainingLogsSettingsSource.ts
# The transcript disk guard (loaded by the logger) uses these dependency-free backend helpers
# for the Postgres volume name and df parsing; copy only them, not the backend graph.
COPY pkg/sulla-desktop/backend/GuestServiceSecretInstallState.ts ./pkg/sulla-desktop/backend/GuestServiceSecretInstallState.ts
COPY pkg/sulla-desktop/backend/Repositories/GuestSettingsSecretRepository.ts ./pkg/sulla-desktop/backend/Repositories/GuestSettingsSecretRepository.ts
COPY pkg/sulla-desktop/backend/sullaRuntime/DataDiskHealthService.ts ./pkg/sulla-desktop/backend/sullaRuntime/DataDiskHealthService.ts
# Remote jobs (agent/app/Services/remoteJobs) import the Mac link reply-channel names and contract types.
COPY pkg/sulla-desktop/main/macLink/MacLinkChannelNames.ts ./pkg/sulla-desktop/main/macLink/MacLinkChannelNames.ts
COPY pkg/sulla-desktop/main/macLink/MacLinkContract.ts ./pkg/sulla-desktop/main/macLink/MacLinkContract.ts
# Spreadsheet agent tools reuse the Files page's dependency-free codec registry and file-type map;
# copy only those two modules, not the Vue page graph.
COPY pkg/sulla-desktop/pages/files/spreadsheet/SpreadsheetCodecRegistry.ts ./pkg/sulla-desktop/pages/files/spreadsheet/SpreadsheetCodecRegistry.ts
COPY pkg/sulla-desktop/pages/files/SpreadsheetFileType.ts ./pkg/sulla-desktop/pages/files/SpreadsheetFileType.ts
COPY tsconfig.json ./tsconfig.json
# Private checkouts can have owner-only permissions. Keep the copied files
# root-owned while giving the runtime user read and directory traversal access.
RUN find /app -name node_modules -prune -o -type d ! -perm -005 -exec chmod a+rx {} + \
  && find /app -name node_modules -prune -o -type f ! -perm -004 -exec chmod a+r {} +
USER node
# Load the real ESM entrypoint as the runtime user. Missing configuration
# deliberately stops startup before it opens database or Redis connections.
RUN env -u SULLA_DATABASE_URL NODE_ENV=production node --import tsx --input-type=module -e "try { await import('./services/sulla-tools/src/index.ts'); throw new Error('Expected tools startup configuration validation'); } catch (error) { if (error.message !== 'SULLA_DATABASE_URL is required') throw error; }"
# Keep the container authority inert even as Desktop's first-run module evolves.
RUN ./node_modules/.bin/tsx -e "import('/app/pkg/sulla-desktop/main/firstRun/pendingCredentials.ts').then(m=>{if(m.getPendingCredential('grok')!==undefined||m.hasPendingCredential('grok'))process.exit(1)})"
# Loading the container's tool approval registration must not arm Desktop's agent completion recovery sweep.
RUN ./node_modules/.bin/tsx -e "import('./services/sulla-tools/src/toolDecisionPortRegistration.ts').then(async()=>{const{agentCompletionProvider}=await import('./pkg/sulla-desktop/agent/app/Providers/AgentCompletionServiceProvider.ts');if(agentCompletionProvider.recovery.isRunning())process.exit(1)})"
# Completion recovery loads the job registry lazily. Exercise that real import graph during the image build
# so missing runtime modules fail the image workflow instead of recurring in production sweeps.
RUN ./node_modules/.bin/tsx -e "import('./pkg/sulla-desktop/agent/tools/agents/jobRegistry.ts').then(({getPendingCompletions})=>{if(typeof getPendingCompletions!=='function')throw new Error('jobRegistry recovery import did not resolve')}).catch(error=>{console.error(error);process.exit(1)})"
# Import the real catalog entrypoint so every manifest/registry dependency must
# resolve while the image is built, rather than failing later in production.
RUN ./node_modules/.bin/tsx -e "import('./services/sulla-tools/src/catalog.ts').then(({initializeCatalog})=>initializeCatalog())"
# Catalog Files read tools load their Files client and settings model only when
# the registry loader runs, so the catalog import above cannot catch a missing
# source file. Construct each through its real loader; nothing executes.
RUN ./node_modules/.bin/tsx -e "import('./services/sulla-tools/src/catalog.ts').then(async({initializeCatalog,listTools})=>{await initializeCatalog();const{toolRegistry}=await import('./pkg/sulla-desktop/agent/tools/registry.ts');for(const name of ['files_history','files_versions','files_collections','files_search','files_list']){if(listTools('files').find(tool=>tool.name===name)?.executionTarget!=='catalog')throw new Error(name+' is not a catalog tool');await toolRegistry.createTool(name)}}).catch(error=>{console.error(error);process.exit(1)})"
# Spreadsheet tools load the CSV/OOXML codecs (fflate) lazily, so the catalog import above cannot
# catch a missing file or package. Import the worker's real graph here.
RUN ./node_modules/.bin/tsx -e "import('./pkg/sulla-desktop/agent/tools/files/spreadsheet/SpreadsheetFilesWorker.ts').then(m=>{if(Object.keys(m).length===0)throw new Error('spreadsheet worker exported nothing')}).catch(error=>{console.error(error);process.exit(1)})"
ENV NODE_ENV=production
WORKDIR /app/services/sulla-tools
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -q -O- http://127.0.0.1:3000/healthz >/dev/null || exit 1
CMD ["/app/node_modules/.bin/tsx", "src/index.ts"]
