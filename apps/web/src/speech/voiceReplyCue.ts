export async function playVoiceReplyCue(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const context = new AudioContext();
  try {
    const duration = 0.19;
    const buffer = context.createBuffer(
      1,
      Math.round(context.sampleRate * duration),
      context.sampleRate,
    );
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) {
      const time = index / context.sampleRate;
      const second = time >= 0.1;
      const position = (time - (second ? 0.1 : 0)) / 0.08;
      if (position < 1) {
        const envelope = Math.sin(Math.PI * position) ** 2;
        samples[index] = 0.045 * envelope * Math.sin(2 * Math.PI * (second ? 660 : 520) * time);
      }
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        signal.removeEventListener("abort", finish);
        resolve();
      };
      source.onended = finish;
      signal.addEventListener("abort", finish, { once: true });
      source.start();
      void context.resume().catch((error: unknown) => {
        signal.removeEventListener("abort", finish);
        reject(error);
      });
    });
  } finally {
    await context.close();
  }
}
