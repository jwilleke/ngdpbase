# WikiContext - The Rendering Orchestrator

`WikiContext` is the central orchestrator for content rendering in ngdpbase. For each page request, a `WikiContext` instance is created to act as a request-scoped container, bundling all information related to the request, such as page details, user information, and the HTTP request itself.

## Core Responsibilities

- __Orchestration__: It manages the entire rendering pipeline, from variable expansion and plugin execution to the final conversion of Markdown to HTML.
- __Data Provision__: It gathers and packages contextual data. Its primary role in the rendering pipeline is to create a plain JavaScript object (containing a `pageContext` property) via its `toParseOptions()` method.
- __Decoupling__: This `pageContext` object, *not* the `WikiContext` instance itself, is passed down to the lower-level rendering systems like `MarkupParser`, `VariableManager`, and `PluginManager`. This design choice is crucial as it decouples the core rendering logic from the `WikiContext` class, meaning plugins and managers are not dependent on `WikiContext` but rather on the simple data structure it provides.
- __Manager Access__: The `WikiContext` object itself holds direct references to all core engine managers (e.g., `RenderingManager`, `PluginManager`), using them to orchestrate the rendering process. __These are convenience handles, not a channel for the caller's identity.__ The managers are created once at boot and shared by every request in flight, and they hold no request state, so `wikiContext.pageManager.getPage(name)` and `engine.getManager('PageManager').getPage(name)` are the same call on the same object. Only the argument carries the caller: any manager call that decides, records, or acts takes the context positionally ([security-developer-guide.md](guides/security-developer-guide.md) P1). Reaching a manager through the context does not pass one.

Inspired by JSPWiki's architectural patterns, `WikiContext` solves the problem of "parameter explosion" by providing a single, consistent object to the upper levels of the application, while ensuring the lower-level components remain decoupled and reusable.

---

__For a more detailed explanation of the API, architecture, and usage examples, please see the [WikiContext Complete Guide](./WikiContext-Complete-Guide.md).__
