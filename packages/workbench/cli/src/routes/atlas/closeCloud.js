import { Stop, command } from '../../lib/command.js'

// Stands in front of the derived command, which would act with no plan shown.
export default command({
  description: 'Not used from here: cloud close does it, after showing what would happen.',
  uses:        ['atlas_closeCloud'],
  async run() { throw new Stop('Use: cloud close') },
})
