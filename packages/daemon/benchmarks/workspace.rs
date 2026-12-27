//! Exercise the daemon's JSON codec and file writes without including fsync latency.
use criterion::{BenchmarkId, Criterion, Throughput, criterion_group, criterion_main};
use std::fs::OpenOptions;
use std::hint::black_box;

// The daemon is a binary, not a library. Use the production codec directly.
#[path = "../src/wire.rs"]
pub mod wire;
use wire::object;

fn workspace(c: &mut Criterion) {
    let mut group = c.benchmark_group("workspace");
    let mut output = OpenOptions::new()
        .write(true)
        .open(if cfg!(windows) { "NUL" } else { "/dev/null" })
        .unwrap();
    for count in [1, 1024] {
        let mut workspaces = Vec::new();
        let mut generations = Vec::new();
        for id in 1..=count {
            let name = format!("project-{id}");
            let path = std::env::temp_dir().join(&name);
            workspaces.push(object! {"name":name.as_str(),"path":path.to_str().unwrap()});
            generations.push(object! {"workspaceName":name,"generation":id});
        }
        let state = object! {
            "version":1, "workspaceGenerationCounter":count, "workspaceGenerations":generations,
            "workspaces":workspaces, "worktrees":vec![], "clients":vec![], "revokedClients":vec![],
            "settings":object! {"detachedRuntimeTtlMs":1800000}
        };
        let json = format!("{state}\n");
        assert!(wire::parse(&json).unwrap() == state);
        group.throughput(Throughput::Bytes(json.len() as u64));
        group.bench_function(BenchmarkId::new("parse", count), |b| {
            b.iter(|| wire::parse(black_box(&json)).unwrap());
        });
        group.bench_function(BenchmarkId::new("write", count), |b| {
            b.iter(|| wire::write_snapshot(&mut output, black_box(&state)).unwrap());
        });
    }
    group.finish();
}

criterion_group!(benches, workspace);
criterion_main!(benches);
