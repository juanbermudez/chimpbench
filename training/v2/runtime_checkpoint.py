"""Save and restore the Ladybug graph and its live bout and plasticity state."""
from __future__ import annotations

from dataclasses import asdict
from hashlib import file_digest
import os
from pathlib import Path
import pickle
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

import ladybug as lb


def _hash(path: Path) -> str:
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def _graph_path(path: Path) -> str:
    return "'" + path.as_posix().replace("'", "''") + "'"


def policy_checkpoint_file(path: Path, sha256: str) -> Path:
    return path.with_name(f"{path.stem}-{sha256}{path.suffix}")


def save_policy_checkpoint(policy, path: Path, *, content_addressed: bool = False) -> str:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with TemporaryDirectory(dir=path.parent) as tmp:
        work = Path(tmp)
        graph = work / "graph"
        wm = policy._wm
        memory = None
        if wm is not None:
            wm.conn.execute(f"EXPORT DATABASE {_graph_path(graph)}").close()
            memory = {k: v for k, v in vars(wm).items() if k not in {"cfg", "db", "conn", "_is_persistent"}}
        settings = asdict(policy.mem_cfg)
        settings.pop("db_path")
        state = (settings, policy.temperature, policy.rng.getstate(), policy._worlds_seen,
                 policy.max_packet_tokens, policy.stage1_token_sum, policy.stage1_token_n,
                 policy.stage2_token_sum, policy.stage2_token_n, memory)
        archive = work / "checkpoint.zip"
        with ZipFile(archive, "w", ZIP_DEFLATED) as out:
            out.writestr("policy.pkl", pickle.dumps(state, protocol=5))
            if wm is not None:
                for file in sorted(graph.rglob("*")):
                    if file.is_file():
                        out.write(file, file.relative_to(work))
        with archive.open("rb") as stream:
            os.fsync(stream.fileno())
        archive.chmod(0o600)
        sha256 = _hash(archive)
        os.replace(archive, policy_checkpoint_file(path, sha256) if content_addressed else path)
        return sha256


def restore_policy_checkpoint(policy, path: Path, expected_hash: str) -> None:
    if _hash(path) != expected_hash:
        raise ValueError("Policy checkpoint hash differs from the simulator checkpoint")
    with TemporaryDirectory() as tmp, ZipFile(path) as saved:
        (settings, temperature, rng, worlds, max_tokens, stage1_sum, stage1_n,
         stage2_sum, stage2_n, memory) = pickle.loads(saved.read("policy.pkl"))
        current = asdict(policy.mem_cfg)
        current.pop("db_path")
        if settings != current or temperature != policy.temperature:
            raise ValueError("Policy checkpoint settings differ")
        policy.close()
        if memory is not None:
            saved.extractall(tmp, [name for name in saved.namelist() if name.startswith("graph/")])
            # IMPORT reconstructs the graph schema and edges in an empty database.
            persist_dir = policy.persist_dir
            policy.persist_dir = None
            db_path = policy.mem_cfg.db_path
            policy.mem_cfg.db_path = ":memory:"
            try:
                wm = policy._model()
            finally:
                policy.mem_cfg.db_path = db_path
                policy.persist_dir = persist_dir
            wm.close()
            wm.db = lb.Database(":memory:", buffer_pool_size=512 * 1024 * 1024, max_db_size=4 * 1024 * 1024 * 1024)
            wm.conn = lb.Connection(wm.db)
            wm.conn.execute(f"IMPORT DATABASE {_graph_path(Path(tmp) / 'graph')}").close()
            vars(wm).update(memory)
        policy.rng.setstate(rng)
        policy._worlds_seen = worlds
        policy.max_packet_tokens = max_tokens
        policy.stage1_token_sum, policy.stage1_token_n = stage1_sum, stage1_n
        policy.stage2_token_sum, policy.stage2_token_n = stage2_sum, stage2_n
