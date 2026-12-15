// App version shown in the site footer, read from package.json. Only the version is exported,
// so nothing else from package.json reaches the client bundle.
import { version } from "../package.json"

export const APP_VERSION: string = version
