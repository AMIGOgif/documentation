# Automa Documentation
📝 Documentation for the [automa](https://github.com/kholid060/automa) chrome extension.

## ARES AI

This repository also hosts **[ARES AI](docs/ares/index.md)** — Autonomous Research and Engineering System, a multi-agent orchestration platform (5 agents, DAG task scheduler, real test→fix loop, validation gate, approval gate, live dashboard). Source and full Arabic documentation live in [`ares/`](ares/README.md); run `cd ares && npm install && npm test` for the 114-test suite.

## Building the Documentation
Install git if you don't already have it, and check out the documentation repo as follows,

```bash
$ git clone https://github.com/AutomaApp/documentation.git
$ cd documentation
```
### Developing
```bash
$ yarn install
$ yarn dev # dev server at http://localhost:8080
```
