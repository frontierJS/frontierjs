import { Stop, command } from '../../lib/command.js'

// Stands in front of the derived command, which would act with no plan shown.
export default command({
  description: 'Not used from here: chat send does it, after showing what would be sent.',
  uses:        ['chat_openDirect'],
  async run() { throw new Stop('Use: chat send <to> --message "..."') },
})
