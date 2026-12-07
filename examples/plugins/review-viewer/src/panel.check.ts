import { defineCheck } from 'orca/testing'

const now = Date.UTC(2026, 11, 7, 12, 0, 0)

export default defineCheck({
  empty: {},
  populatedWithTrustBanner: {
    requests: {
      'review-viewer.getState': () => ({
        updatedAt: now,
        activeWorkspacePath: '/path/to/demoapp',
        activeProjectId: 'demoapp',
        buildsRoots: ['/path/to/builds/demoapp'],
        trackedProcessCount: 1,
        highlightedBuildId: 'cli:demoapp-1042',
        highlightedStageId: 'qa-combat',
        providerHealth: { ok: true, url: 'http://127.0.0.1:9876', detail: 'healthy' },
        lastAction: {
          ok: true,
          status: 'ok',
          message: 'Focused DemoAppClient (1042) in App Viewer.',
          timestamp: now,
          uri: 'orca-review://jump?project=demoapp&stage=qa-combat'
        },
        manifests: [
          {
            workspacePath: '/path/to/demoapp',
            manifestPath: '/path/to/demoapp/.delivery/project.json',
            source: 'delivery',
            contentHash: 'abcdef1234567890abcdef1234567890',
            trusted: false,
            previouslyTrustedHash: null,
            projectId: 'demoapp',
            engine: 'ue5.8',
            adapters: {
              versionStatus: '/path/to/demoapp/scripts/delivery/version_status.py',
              reviewJump: '/path/to/demoapp/scripts/delivery/review_jump.py'
            },
            buildsDirs: ['/path/to/builds/demoapp'],
            stages: [
              {
                id: 'qa-combat',
                kind: 'play-stage',
                description: 'QA combat room',
                requiresPie: true
              },
              {
                id: 'pixel-streaming',
                kind: 'open-url',
                description: 'Browser Web Preview',
                webPlayUrl: 'https://preview.example.com/demoapp/stage'
              }
            ]
          }
        ],
        builds: [
          {
            id: 'cli:demoapp-1042',
            appName: 'DemoAppClient',
            projectId: 'demoapp',
            buildNumber: '1042',
            version: '0.9.4',
            commit: '1234567890abcdef',
            branch: 'develop',
            safeCommit: '1234567890abcdef',
            badges: [{ name: 'Win64', state: 'success' }],
            updatedAt: now - 120_000,
            folderPath: '/path/to/builds/demoapp/1042',
            webPlayUrl: 'https://preview.example.com/demoapp/1042',
            provider: 'cli',
            running: true,
            trackedByViewer: true,
            inclusion: {
              state: 'superseded',
              targetCommit: '1234567890abcdef',
              headCommit: 'fedcba0987654321',
              branch: 'develop',
              touchedFiles: ['Source/DemoApp/Combat/Hitbox.cpp'],
              supersedingCommits: [
                {
                  sha: 'fedcba0987654321',
                  shortSha: 'fedcba0',
                  subject: 'fix hitbox sweep',
                  overlappingFiles: ['Source/DemoApp/Combat/Hitbox.cpp']
                }
              ]
            }
          }
        ]
      })
    }
  }
})
