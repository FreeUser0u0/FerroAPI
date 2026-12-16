use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use crate::models::import::ImportPlan;

/// Maximum number of previewed plans kept in memory.
pub const MAX_CACHED_PLANS: usize = 8;
/// Time a preview stays applicable.
pub const PLAN_TTL: Duration = Duration::from_secs(15 * 60);

struct CachedPlan {
    plan: ImportPlan,
    created: Instant,
}

/// Bounded, expiring cache for parsed imports.
#[derive(Default)]
pub struct ImportCache {
    plans: HashMap<String, CachedPlan>,
    order: VecDeque<String>,
}

impl ImportCache {
    pub fn insert(&mut self, plan: ImportPlan) -> String {
        self.prune();
        while self.plans.len() >= MAX_CACHED_PLANS {
            if let Some(oldest) = self.order.pop_front() {
                self.plans.remove(&oldest);
            } else {
                break;
            }
        }
        let import_id = uuid::Uuid::now_v7().to_string();
        self.order.push_back(import_id.clone());
        self.plans.insert(
            import_id.clone(),
            CachedPlan {
                plan,
                created: Instant::now(),
            },
        );
        import_id
    }

    pub fn get(&self, import_id: &str) -> Option<ImportPlan> {
        self.plans
            .get(import_id)
            .filter(|cached| cached.created.elapsed() <= PLAN_TTL)
            .map(|cached| cached.plan.clone())
    }

    pub fn remove(&mut self, import_id: &str) -> bool {
        let removed = self.plans.remove(import_id).is_some();
        self.order.retain(|id| id != import_id);
        removed
    }

    fn prune(&mut self) {
        let expired: Vec<String> = self
            .plans
            .iter()
            .filter(|(_, cached)| cached.created.elapsed() > PLAN_TTL)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            self.remove(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{ImportCache, MAX_CACHED_PLANS};
    use crate::models::import::{ImportFormat, ImportPlan};

    fn plan(name: &str) -> ImportPlan {
        ImportPlan::new(ImportFormat::Curl, name.to_owned())
    }

    #[test]
    fn cache_is_bounded_and_evicts_the_oldest_plan() {
        let mut cache = ImportCache::default();
        let mut ids = Vec::new();
        for index in 0..MAX_CACHED_PLANS + 2 {
            ids.push(cache.insert(plan(&format!("plan {index}"))));
        }
        assert!(cache.get(&ids[0]).is_none());
        assert!(cache.get(&ids[1]).is_none());
        assert!(cache.get(ids.last().expect("last")).is_some());
    }

    #[test]
    fn cancel_removes_a_cached_plan() {
        let mut cache = ImportCache::default();
        let id = cache.insert(plan("one"));
        assert!(cache.get(&id).is_some());
        assert!(cache.remove(&id));
        assert!(cache.get(&id).is_none());
    }
}
