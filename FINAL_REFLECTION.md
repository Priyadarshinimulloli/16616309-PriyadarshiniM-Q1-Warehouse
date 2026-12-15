Warehouse workers use handheld scanners over wifi to move ,pick and recieve bin.Here each action has a unique transaction_id.
The server checks for four rules when it gets request:
1.When same action is sent it will consider one using unique id.
2.When 2 things are picked from same bin only one is valid.
3.No mixing of bacth
4.No erase history


Techstack
Node,typescript,fastify,docker