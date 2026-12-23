import { fileURLToPath } from 'node:url';
import { basename, dirname, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config, FileCopy, Service } from './config.ts';
import { exec, tryExec, type ExecOptions, type ExecResult } from './exec.ts';

const IMAGES = fileURLToPath(new URL('../images/', import.meta.url));
const BASE_IMAGE = 'factory-base';
const PROXY = 'http://egress:8080';
const SERVICE_READY_MS = 5 * 60_000;

/** The isolated network needs Docker 28. */
export async function requireDocker(): Promise<void> {
  const version = (await exec('docker', ['version', '--format', '{{.Server.Version}}'])).trim();
  if (parseInt(version, 10) < 28) throw new Error(`Docker is version ${version}; the factory needs 28 or later`);
}

/**
 * One run's containers. The agent and its services share an internal network with no route out;
 * the egress proxy is the one container that is on the outside network too.
 */
export class Sandbox {
  private readonly id: string;
  private readonly signal: AbortSignal;
  /** Ends what is still under way when the run is removed, such as the download for another service. */
  private readonly over = new AbortController();
  private readonly creating: Promise<string>[] = [];

  constructor(id: string, signal?: AbortSignal) {
    this.id = id;
    this.signal = AbortSignal.any([this.over.signal, ...(signal ? [signal] : [])]);
  }

  /** Builds the base image and the repo's image on top of it. Docker's cache makes a repeat cheap. */
  async build(config: Config): Promise<void> {
    // FACTORY_BASE_IMAGE names a base that is already built, such as one from a registry.
    const prebuilt = process.env.FACTORY_BASE_IMAGE;
    if (prebuilt) await this.docker('tag', prebuilt, BASE_IMAGE);
    else await this.docker('build', '--quiet', '-t', BASE_IMAGE, '-f', `${IMAGES}base.Dockerfile`, IMAGES);
    await this.docker('build', '--quiet', '-t', this.id, '-f', config.dockerfile, dirname(config.dockerfile));
  }

  async start(config: Config): Promise<void> {
    // Isolated: an internal network still has an address on this computer, and with it a way to
    // every program here that listens on all interfaces. Needs Docker 28.
    const isolated = ['--internal', '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated'];
    await this.create('network', 'create', ...isolated, ...this.label(), this.id);
    await this.create('network', 'create', ...this.label(), `${this.id}-out`);
    await this.startProxy(['api.anthropic.com', ...config.allowHosts]);
    await Promise.all(config.services.map((service) => this.startService(service)));
    await this.startAgent(config);
  }

  private async startProxy(hosts: string[]): Promise<void> {
    await this.create(
      'create', ...this.names('egress'), ...this.locked(), '--memory', '256m',
      '-e', `ALLOW_HOSTS=${hosts.join(',')}`, BASE_IMAGE, 'node', '/opt/factory/egress-proxy.mjs',
    );
    await this.docker('network', 'connect', `${this.id}-out`, this.container('egress'));
    await this.docker('start', this.container('egress'));
  }

  private async startService(service: Service): Promise<void> {
    const name = this.container(service.name);
    // Apart from the start, since a stop must not wait for a download.
    const local = await tryExec('docker', ['image', 'inspect', service.image], { signal: this.signal });
    if (local.code !== 0) await this.docker('pull', '--quiet', service.image);
    await this.create('run', '--detach', ...this.names(service.name), ...envArgs(service.env), service.image);
    await this.copyFiles(name, service.files, '/');
    if (service.ready) await this.waitUntilReady(name, service.ready);
    if (service.prepare) await this.docker('exec', name, 'sh', '-c', service.prepare);
  }

  private async waitUntilReady(name: string, command: string): Promise<void> {
    const deadline = Date.now() + SERVICE_READY_MS;
    for (;;) {
      const check = await tryExec('docker', ['exec', name, 'sh', '-c', command], { signal: this.signal });
      if (check.code === 0) return;
      if (Date.now() > deadline) {
        const logs = await tryExec('docker', ['logs', '--tail', '30', name]);
        throw new Error(`${name} was not ready in time\n${check.stderr || check.stdout}\n${logs.stdout}${logs.stderr}`);
      }
      await sleep(2000, undefined, { signal: this.signal });
    }
  }

  private async startAgent(config: Config): Promise<void> {
    const missing = config.secrets.filter((name) => !process.env[name]);
    if (missing.length) throw new Error(`Set ${missing.join(', ')}: factory.yml lists it under secrets`);
    const noProxy = ['localhost', '127.0.0.1', '::1', ...config.services.map((service) => service.name)].join(',');
    const env = {
      ...config.env,
      HTTPS_PROXY: PROXY, https_proxy: PROXY, HTTP_PROXY: PROXY, http_proxy: PROXY,
      NO_PROXY: noProxy, no_proxy: noProxy,
    };
    await this.create(
      'run', '--detach', '--init', ...this.names('agent'), ...this.locked(),
      // For the root `chown` in copyToAgent. The agent user holds no capability and cannot gain one.
      '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE',
      '--memory', config.limits.memory, '--shm-size', '1g',
      // Names only: Docker reads the values from this process, so they stay out of the process list.
      ...envArgs(env), ...config.secrets.flatMap((name) => ['-e', name]), this.id, 'sleep', 'infinity',
    );
  }

  /** Runs a command in the agent's container, in the checkout. `passEnv` names variables to hand over. */
  agent(command: string[], options: ExecOptions & { passEnv?: string[] } = {}): Promise<ExecResult> {
    const pass = (options.passEnv ?? []).flatMap((name) => ['-e', name]);
    return tryExec('docker', ['exec', '-i', ...pass, this.container('agent'), ...command], { signal: this.signal, ...options });
  }

  async mustAgent(command: string[]): Promise<string> {
    const result = await this.agent(command);
    if (result.code !== 0) throw new Error(`${command.join(' ')}\n${(result.stderr + result.stdout).trim().slice(-4000)}`);
    return result.stdout.trimEnd();
  }

  async copyToAgent(files: FileCopy[]): Promise<void> {
    const agent = this.container('agent');
    for (const file of files) {
      let to = posix.resolve('/work', file.to);
      // Only what is copied gets a new owner, not the folder that it lands in.
      if ((await this.agent(['test', '-d', to])).code === 0) to = posix.join(to, basename(file.from));
      await this.copyFiles(agent, [file], '/work');
      // `docker cp` keeps this computer's owner, whom the agent user cannot write as.
      await this.docker('exec', '--user', 'root', agent, 'chown', '-Rh', 'agent:agent', '--', to);
    }
  }

  private async copyFiles(name: string, files: FileCopy[], root: string): Promise<void> {
    for (const { from, to } of files) {
      const path = posix.resolve(root, to);
      await this.docker('exec', name, 'mkdir', '-p', '--', posix.dirname(path));
      await this.docker('cp', from, `${name}:${path}`);
    }
  }

  /** What the proxy refused: the first place to look when a run cannot download something. */
  async refusedRequests(): Promise<string[]> {
    const logs = await tryExec('docker', ['logs', this.container('egress')]);
    return [...new Set(logs.stdout.split('\n').filter((line) => /^(refused|failed) /.test(line)))];
  }

  /** Removes every container and network of this run. Ignores the signal, so it also works after a stop. */
  async remove(): Promise<void> {
    this.over.abort();
    await Promise.allSettled(this.creating);
    const filter = ['--filter', `label=factory.run=${this.id}`];
    const containers = (await exec('docker', ['ps', '-aq', ...filter])).split('\n').filter(Boolean);
    if (containers.length) await exec('docker', ['rm', '--force', '--volumes', ...containers]);
    const networks = (await exec('docker', ['network', 'ls', '-q', ...filter])).split('\n').filter(Boolean);
    if (networks.length) await exec('docker', ['network', 'rm', ...networks]);
    // Only the tag goes; the layers stay in the build cache for the next run.
    await tryExec('docker', ['image', 'rm', '--no-prune', this.id]);
  }

  private container(name: string): string {
    return `${this.id}-${name}`;
  }

  private label(): string[] {
    return ['--label', `factory.run=${this.id}`];
  }

  private names(name: string): string[] {
    return ['--name', this.container(name), ...this.label(), '--network', this.id, '--network-alias', name];
  }

  private locked(): string[] {
    return ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '4096'];
  }

  /** Not cut off by a stop: Docker would still finish it, after `remove` has looked for what to remove. */
  private async create(...args: string[]): Promise<void> {
    this.signal.throwIfAborted();
    const created = exec('docker', args, { detached: true });
    this.creating.push(created);
    await created;
    this.signal.throwIfAborted();
  }

  private docker(...args: string[]): Promise<string> {
    return exec('docker', args, { signal: this.signal });
  }
}

function envArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
}
