import { hasGradleMarkers } from './project-folder.ts';
import { declaresAppDependency, readPackageJson } from '../workspace/project-files.ts';
import type { ProjectIntegration } from './project-registry.ts';

export const nativeAndroidIntegration: ProjectIntegration = {
  id: 'native-android',
  inspect(root) {
    if (declaresAppDependency(readPackageJson(root)) || !hasGradleMarkers(root)) return null;
    return {
      root: 'candidate',
      application: true,
      platforms: () => ['android'],
      validate: (operation) => (operation === 'android' ? null : undefined),
      android: async () => (await import('./native-android.ts')).nativeAndroidProject(root),
      doctor: async () => (await import('./native-android.ts')).nativeAndroidDoctor(root),
    };
  },
};
