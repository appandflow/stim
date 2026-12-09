# Unreleased

## Changed

- **Critical disk cleanup can remove large dependency trees from dormant linked worktrees.** Rung 10 takes marked `node_modules` or `ios/Pods` trees with fresh private sizes above `disk.criticalDependencyMinGb` (1 GiB by default), largest first while their volume is still critical. It leaves main checkouts and worktrees in use alone. Dry runs show estimated private bytes, and acting runs record the volume's actual gain. [#7189](https://github.com/appandflow/stim/issues/7189)
