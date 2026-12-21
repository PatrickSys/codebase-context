/** Only a completed comparison or build can cover a watcher notification. */
export class AutoRefreshController {
  private revision = 0;
  private covered = 0;

  get changeRevision(): number {
    return this.revision;
  }

  get pending(): boolean {
    return this.covered < this.revision;
  }

  onFileChange(): void {
    this.revision++;
  }

  acknowledge(revision: number): void {
    this.covered = Math.max(this.covered, revision);
  }
}
