import { createEnforcementView } from './view';

describe('the summary of what the first live runs would do', () => {
  it('is not given without a configuration, which would read as "nothing"', async () => {
    const view = createEnforcementView({
      config: undefined,
      shadowMode: true,
      store: { jobHistory: async () => ({}) },
    } as never);
    expect(await view.liveJobs()).toBeUndefined();
  });
});
