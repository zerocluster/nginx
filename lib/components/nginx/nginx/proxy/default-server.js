import path from "node:path";
import ejs from "#core/ejs";
import { validateAlpnProtocolName } from "#core/validate";
import NginxServerNames from "./server-names.js";

const httpConfigTemplate = await ejs.fromFile( new URL( "../../resources/server.http-default.nginx.conf", import.meta.url ) ),
    streamConfigTemplate = await ejs.fromFile( new URL( "../../resources/server.stream-default.nginx.conf", import.meta.url ) );

export default class NginxProxyDefaultServer {
    #nginx;
    #port;
    #type;
    #useProxyProtocol;
    #useTls;
    #alpnProtocol;
    #serverNames;
    #configPath;
    #sortWeight;

    constructor ( nginx, { port, type, useProxyProtocol, useTls, alpnProtocol } = {} ) {
        this.#nginx = nginx;
        this.#port = this.#nginx.validateIpPort( port );

        // type
        if ( this.#port === 80 ) {
            this.#type = type || "http";
            useTls ??= false;
        }
        else if ( this.#port === 443 ) {
            this.#type = type || "http";
            useTls ??= true;
        }
        else {
            this.#type = type || "tcp";
        }

        if ( this.#type === "udp" ) {
            useTls = false;
            useProxyProtocol = false;
        }

        this.#useTls = Boolean( useTls );

        this.#alpnProtocol = this.#type === "tcp" && this.#useTls && validateAlpnProtocolName( alpnProtocol )
            ? alpnProtocol
            : null;

        this.#useProxyProtocol = Boolean( useProxyProtocol );

        this.#serverNames = new NginxServerNames( this.#nginx );
    }

    // static
    static get compare () {
        return ( a, b ) => a.compare( b );
    }

    // properties
    get nginx () {
        return this.#nginx;
    }

    get app () {
        return this.#nginx.app;
    }

    get configPath () {
        if ( !this.#configPath ) {
            const dirname = [ this.nginx.configsDir ],
                filename = [ this.port ];

            if ( this.isHttp ) {
                dirname.push( "http-servers" );
            }
            else {
                dirname.push( "stream-servers" );
            }

            if ( this.isTcp ) {
                filename.push( "tcp" );
            }
            else if ( this.isUdp ) {
                filename.push( "udp" );
            }

            if ( this.useTls ) filename.push( "tls" );

            if ( this.alpnProtocol ) filename.push( "alpn", encodeURIComponent( this.alpnProtocol ) );

            if ( this.proxy ) {
                filename.push( this.proxy.id );
            }
            else {
                filename.push( "default" );
            }

            dirname.push( filename.join( "-" ) + ".nginx.conf" );

            this.#configPath = path.join( ...dirname );
        }

        return this.#configPath;
    }

    get port () {
        return this.#port;
    }

    get type () {
        return this.#type;
    }

    get isHttp () {
        return this.#type === "http";
    }

    get isTcp () {
        return this.#type === "tcp";
    }

    get isUdp () {
        return this.#type === "udp";
    }

    get useProxyProtocol () {
        return this.#useProxyProtocol;
    }

    get useTls () {
        return this.#useTls;
    }

    get alpnProtocol () {
        return this.#alpnProtocol;
    }

    get serverNames () {
        return this.#serverNames;
    }

    get isDefaultServer () {
        if ( this.isHttp || this.useTls ) {
            return !this.serverNames.hasServerNames;
        }
        else {
            return true;
        }
    }

    get useQuic () {
        return this.nginx.quicEnabled && this.isHttp && this.useTls;
    }

    get acmeLocation () {
        if ( this.isHttp && this.port === 80 && !this.useTls && this.app.privateHttpServer && this.app.acme?.httpEnabled ) {
            return this.app.acme.httpLocation;
        }
        else {
            return;
        }
    }

    get acmeUpstream () {
        if ( this.acmeLocation ) {
            if ( !this.app.privateHttpServer.hostname ) {
                return;
            }
            else if ( this.app.privateHttpServer.port ) {
                if ( this.app.privateHttpServer.hostname === "0.0.0.0" ) {
                    return `http://127.0.0.1:${ this.app.privateHttpServer.port }`;
                }
                else {
                    return `http://${ this.app.privateHttpServer.hostname }:${ this.app.privateHttpServer.port }`;
                }
            }
            else {
                return `http://unix:${ this.app.privateHttpServer.hostname }:`;
            }
        }
        else {
            return;
        }
    }

    get sortWeight () {
        if ( this.#sortWeight == null ) {
            if ( this.isHttp ) {
                this.#sortWeight = 10;
            }
            else if ( this.isTcp ) {
                this.#sortWeight = 20;
            }
            else if ( this.isUdp ) {
                this.#sortWeight = 30;
            }

            if ( this.useProxyProtocol ) {
                this.#sortWeight += 5;
            }
        }

        return this.#sortWeight;
    }

    // public
    async generateConfig ( { localAddress } = {} ) {
        var config;

        if ( this.isHttp ) {
            config = await httpConfigTemplate.render( {
                "nginx": this.nginx,
                "server": this,
                localAddress,
                "listen": this._buildListen( localAddress ),
            } );
        }
        else {
            config = await streamConfigTemplate.render( {
                "nginx": this.nginx,
                "server": this,
                localAddress,
                "listen": this._buildListen( localAddress ),
            } );
        }

        return config.trim() + "\n";
    }

    compare ( nginxProxyServer ) {
        return this.sortWeight - nginxProxyServer.sortWeight;
    }

    [ Symbol.for( "nodejs.util.inspect.custom" ) ] ( depth, options, inspect ) {
        const spec = {
            "port": this.port,
            "type": this.type,
            "useTls": this.useTls,
            "useProxyProtocol": this.useProxyProtocol,
            "alpnProtocol": this.alpnProtocol,
        };

        return `${ this.constructor.name }: ${ inspect( spec, options ) }`;
    }

    // protected
    _buildListen ( localAddress ) {
        const listen = [];

        if ( localAddress ) {
            listen.push( `"${ localAddress }"${ this.#getListenOptions( false, localAddress.startsWith( "unix:" ) ) }` );
        }
        else {
            if ( this.nginx.listenIpV4 ) {
                listen.push( `*:${ this.port }${ this.#getListenOptions( this.useProxyProtocol ) }` );
            }

            if ( this.nginx.listenIpV6 ) {
                listen.push( `[::]:${ this.port }${ this.#getListenOptions( this.useProxyProtocol ) }` );
            }
        }

        if ( this.useQuic ) {
            if ( this.nginx.listenIpV4 ) {
                listen.push( `*:${ this.port }${ this.#getListenOptionsQuic() }` );
            }

            if ( this.nginx.listenIpV6 ) {
                listen.push( `[::]:${ this.port }${ this.#getListenOptionsQuic() }` );
            }
        }

        return listen;
    }

    // private
    #getListenOptions ( useProxyProtocol, isUnixSocket ) {
        const options = [];

        if ( this.isUdp ) {
            options.push( "udp" );
        }
        else if ( this.isDefaultServer ) {
            options.push( "default_server" );
        }

        if ( useProxyProtocol ) {
            options.push( "proxy_protocol" );
        }

        if ( this.useTls ) {
            options.push( "ssl" );
        }

        let listenOptions;

        if ( this.isUdp ) {
            listenOptions = isUnixSocket
                ? this.#nginx.config.unixUdpListenOptions
                : this.#nginx.config.udpListenOptions;
        }
        else if ( this.isDefaultServer ) {
            listenOptions = isUnixSocket
                ? this.#nginx.config.unixTcpListenOptions
                : this.#nginx.config.tcpListenOptions;
        }

        if ( listenOptions ) options.push( listenOptions );

        return options.length
            ? " " + options.join( " " )
            : "";
    }

    #getListenOptionsQuic () {
        const options = [];

        if ( this.useQuic ) {
            if ( this.isDefaultServer ) {
                options.push( "default_server" );
            }

            options.push( "quic" );

            if ( this.isDefaultServer ) {
                options.push( this.#nginx.config.udpListenOptions );
            }
        }

        return options.length
            ? " " + options.join( " " )
            : "";
    }
}
