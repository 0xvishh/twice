"""Harbor agent for scripts/realbench.py's Terminal-Bench runs: the host's Claude Code (it can't
authenticate inside a task container), with its Bash in the trial's container (scripts/realbench-bash)
and its file tools on the container's working directory, mounted from the container's rootfs into a
mount namespace of the agent's own. realbench.py prepares everything else in the slot directory
(`agent.json`: the arm's environment and the command) and mounts the slot into the container.
"""

import asyncio
import json
import os
import signal
import subprocess
from pathlib import Path

from harbor.agents.base import BaseAgent
from harbor.environments.docker.docker import _sanitize_docker_compose_project_name


def _docker(*args):
    return subprocess.run(["docker", *args], capture_output=True, text=True, check=True).stdout


class HostClaudeCode(BaseAgent):
    def __init__(self, logs_dir, model_name=None, slot=None, **kwargs):
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        self.slot = Path(slot)

    @staticmethod
    def name():
        return "realbench-claude-code"

    def version(self):
        return "1"

    async def setup(self, environment):
        pass

    async def run(self, instruction, environment, context):
        spec = json.loads((self.slot / "agent.json").read_text())
        project = _sanitize_docker_compose_project_name(environment.session_id)
        ctr = _docker("ps", "-q", "--no-trunc", "--filter", f"label=com.docker.compose.project={project}",
                      "--filter", "label=com.docker.compose.service=main").split()[0]
        info = json.loads(_docker("inspect", ctr))[0]
        workdir = info["Config"]["WorkingDir"] or "/app"
        image_path = next((e[5:] for e in info["Config"]["Env"] or [] if e.startswith("PATH=")), "")
        _docker("exec", ctr, "touch", "/etc/rb-env")
        if subprocess.run(["docker", "exec", ctr, "test", "-d", "/opt/miniconda3/envs/testbed/bin"]).returncode == 0:
            # SWE-bench images: the task's tests run in the conda env `testbed`
            _docker("exec", ctr, "bash", "-c", "echo 'source /opt/miniconda3/etc/profile.d/conda.sh && conda activate "
                    "testbed' > /etc/rb-env && ln -sf /etc/rb-env /etc/profile.d/zz-rb-env.sh")
            image_path = f"/opt/miniconda3/envs/testbed/bin:{image_path}"
        Path(workdir).mkdir(parents=True, exist_ok=True)  # the mount point on this host
        env = {**spec["env"], "RB_CTR": ctr, "PATH": f"{image_path}:{spec['env']['PATH']}"}
        root = f"/var/lib/docker/rootfs/overlayfs/{ctr}{workdir}"
        cmd = ["unshare", "-m", "sh", "-c", f'mount --bind "{root}" "{workdir}" && cd "{workdir}" && exec "$@"',
               "sh", *spec["cmd"][:2], instruction, *spec["cmd"][2:]]
        with open(self.slot / "agent.jsonl", "w") as out:
            proc = await asyncio.create_subprocess_exec(*cmd, env=env, stdout=out, stderr=asyncio.subprocess.PIPE,
                                                        stdin=subprocess.DEVNULL, start_new_session=True)
            try:
                _, err = await proc.communicate()
                (self.slot / "agent.stderr").write_bytes(err[-4000:])
            except asyncio.CancelledError:  # Harbor's agent timeout: the verifier still runs
                os.killpg(proc.pid, signal.SIGKILL)
                (self.slot / "agent.stderr").write_text("timeout")
                raise
