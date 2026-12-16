export default Super =>
    class extends Super {

        // public
        async [ "API_get-certificates" ] ( ctx, serverNames ) {
            if ( !Array.isArray( serverNames ) ) serverNames = [ serverNames ];

            const certificates = {};

            await Promise.all(
                serverNames.map( serverName => {
                    if ( this.app.acme?.canGetCertificate( serverName ) ) {
                        return this.app.acme
                            .getCertificate( serverName, {
                                "pem": true,
                            } )
                            .then( res => {
                                if ( res.ok ) {
                                    certificates[ serverName ] = {
                                        "certificate": res.data.certificate,
                                        "privateKey": res.data.privateKey,
                                        "fingerprint": res.data.fingerprint,
                                        "expires": res.data.expires,
                                    };
                                }
                                else {
                                    certificates[ serverName ] = null;
                                }

                                return res;
                            } );
                    }
                    else {
                        certificates[ serverName ] = null;
                    }
                } )
            );

            return result( 200, certificates );
        }

        async [ "API_clear-cache" ] ( ctx ) {
            await this.app.nginx.clearCache();

            return result( 200 );
        }
    };
