import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Input, Popconfirm, Space, Spin, Tabs, Typography, message } from 'antd';
import { CopyOutlined, ReloadOutlined, WindowsOutlined, AppleOutlined } from '@ant-design/icons';
import Api from '@features/global/framework/api-service';

const { Title, Text, Paragraph } = Typography;

type Address = {
  enabled: boolean;
  port: number;
  path: string;
  local_host: string | null;
  vpn_host: string | null;
};

const ROUTE = '/internal/services/webdav/v1/address';

/**
 * Écran "Lecteur réseau" : adresse personnelle pour monter rDrive comme un
 * disque sous Windows (Explorateur) ou macOS (Finder), sans mot de passe ni
 * réglage, et bouton pour la régénérer (révoque l'ancienne).
 */
const NetworkDrive: React.FC = () => {
  const [address, setAddress] = useState<Address | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (regenerate = false) => {
    setLoading(true);
    setError(null);
    try {
      const result = regenerate
        ? await Api.post<object, Address>(`${ROUTE}/regenerate`, {})
        : await Api.get<Address>(ROUTE);
      if (!result?.path) throw new Error('réponse invalide');
      setAddress(result);
      if (regenerate) message.success('Nouvelle adresse créée : l’ancienne ne fonctionne plus.');
    } catch (e) {
      setError('Impossible de récupérer l’adresse du lecteur réseau.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  // Adresses possibles : celle utilisée pour ouvrir rDrive en premier, puis
  // l'adresse locale et l'adresse VPN de la box si elles sont différentes.
  const urls: { label: string; url: string }[] = [];
  if (address) {
    const seen = new Set<string>();
    const add = (label: string, host: string | null) => {
      if (!host || seen.has(host)) return;
      seen.add(host);
      urls.push({ label, url: `http://${host}:${address.port}${address.path}` });
    };
    const current = window.location.hostname;
    const isPublicDomain = !/^(\d+\.){3}\d+$/.test(current) && !current.endsWith('.local') && current !== 'localhost';
    if (!isPublicDomain) add('Adresse actuelle', current);
    add('Sur le réseau local', address.local_host);
    add('À distance, via le VPN', address.vpn_host);
  }

  const copy = (url: string) => {
    navigator.clipboard
      ?.writeText(url)
      .then(() => message.success('Adresse copiée'))
      .catch(() => message.info('Sélectionnez l’adresse puis copiez-la (Ctrl+C)'));
  };

  return (
    <div style={{ padding: 24, maxWidth: 720 }}>
      <Title level={3} style={{ marginTop: 0 }}>
        Lecteur réseau
      </Title>
      <Paragraph type="secondary">
        Ouvrez vos fichiers rDrive directement dans l&apos;Explorateur Windows ou le Finder, comme
        un disque : glisser-déposer, renommer, déplacer, supprimer.
      </Paragraph>

      {loading && !address && <Spin />}
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      {address && !address.enabled && (
        <Alert type="warning" showIcon message="Le lecteur réseau est désactivé sur ce serveur." />
      )}

      {address && address.enabled && (
        <>
          <Card size="small" title="Votre adresse personnelle" style={{ marginBottom: 16 }}>
            <Space direction="vertical" size={14} style={{ width: '100%' }}>
              {urls.map(({ label, url }) => (
                <div key={url}>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 4, fontSize: 13 }}>
                    {label}
                  </Text>
                  {/* Space.Compact : champ et bouton collés, même hauteur, sans décalage */}
                  <Space.Compact style={{ width: '100%' }}>
                    <Input
                      readOnly
                      value={url}
                      onFocus={e => e.target.select()}
                      style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 13 }}
                    />
                    <Button type="primary" icon={<CopyOutlined />} onClick={() => copy(url)}>
                      Copier
                    </Button>
                  </Space.Compact>
                </div>
              ))}
            </Space>
            <Alert
              style={{ marginTop: 16 }}
              type="warning"
              showIcon
              message="Cette adresse donne accès à vos fichiers sans mot de passe : ne la partagez pas."
            />
          </Card>

          <Tabs
            items={[
              {
                key: 'windows',
                label: (
                  <span>
                    <WindowsOutlined /> Windows
                  </span>
                ),
                children: (
                  <ol style={{ paddingLeft: 20, lineHeight: 1.9 }}>
                    <li>Ouvrez l&apos;Explorateur, clic droit sur « Ce PC » → « Connecter un lecteur réseau ».</li>
                    <li>Choisissez une lettre, collez l&apos;adresse ci-dessus dans « Dossier », puis « Terminer ».</li>
                    <li>Le lecteur rDrive apparaît dans « Ce PC ». Aucun mot de passe n&apos;est demandé.</li>
                    <li>
                      <Text type="secondary">
                        Windows limite par défaut les fichiers à 50 Mo sur un lecteur réseau de ce type :
                        pour les plus gros, utilisez l&apos;interface web.
                      </Text>
                    </li>
                  </ol>
                ),
              },
              {
                key: 'mac',
                label: (
                  <span>
                    <AppleOutlined /> macOS
                  </span>
                ),
                children: (
                  <ol style={{ paddingLeft: 20, lineHeight: 1.9 }}>
                    <li>Dans le Finder, menu « Aller » → « Se connecter au serveur… » (Cmd+K).</li>
                    <li>Collez l&apos;adresse ci-dessus, puis « Se connecter ».</li>
                    <li>Si une fenêtre d&apos;identification apparaît, choisissez « Invité ».</li>
                  </ol>
                ),
              },
            ]}
          />

          <Popconfirm
            title="L’ancienne adresse cessera de fonctionner sur tous vos appareils. Continuer ?"
            okText="Régénérer"
            cancelText="Annuler"
            onConfirm={() => load(true)}
          >
            <Button icon={<ReloadOutlined />} loading={loading} style={{ marginTop: 8 }}>
              Générer une nouvelle adresse
            </Button>
          </Popconfirm>
        </>
      )}
    </div>
  );
};

export default NetworkDrive;
